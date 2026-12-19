/**
 * One Comms pass: route a lane, triage the local inbox, archive bulk and bot
 * mail, and put every reply through the send policy. A delivered reply also
 * resolves its inbox message into the archive — never a resend — so pending
 * depth counts only mail still awaiting a reply. Delivery uses a
 * ChannelAdapter or a sanctioned LinkedIn connector. This module opens no
 * network client of its own.
 */
import { createHash } from 'node:crypto';
import { CHANNEL_IDS, type ChannelAdapter, type ChannelId, type DeliverResult } from '../agents/channel-policy.js';
import { getChannelAdapter, listChannelRegistry } from '../agents/channel-registry.js';
import { readLocalSendPolicy } from '../agents/send-gate.js';
import { createDraft } from '../cos/drafts.js';
import { parseSince } from '../fleet/agent-messages.js';
import { scrubSecrets } from '../util/scrub.js';
import { COMMS_AGENT_ROLE } from './role.js';
import {
  COMMS_TRANSPORTS, decideSend, isCommsTransport, readKillState, readPauseState,
  type CommsTransport, type KillState, type LinkedInMode, type SendAttempt, type StandingApproval,
} from './policy.js';
import {
  appendArchive, appendDraft, appendOwnerNotice, appendRunRecord, appendSendLog, listDrafts, readArchive, readInbox, readOwnerApprovals, readOwnerNotices, readRunHistory, readRunJournal, readSendLog, writeInbox,
  type ApprovalsReason, type CommsDraft, type CommsRunRecord, type OwnerApprovals,
} from './store.js';
import { classifyMessage, MAIL_CLASSES, triageInbox, type InboxMessage, type MailClass, type TriageSummary } from './triage.js';

export interface LinkedInConnector {
  mode: 'official-api' | 'sanctioned-connector';
  deliver: (attempt: SendAttempt) => Promise<DeliverResult>;
}

export interface CommsRunOptions {
  runsDir: string;
  lanes?: readonly string[];
  now?: () => string;
  kill?: () => KillState;
  paused?: () => boolean;
  /**
   * `injected` is the test seam. CLI and MCP leave this unset, which reads only
   * the fixed owner file and refuses an approvals or owners override.
   */
  approvalsSource?: 'owner-file' | 'injected';
  approvals?: readonly StandingApproval[];
  owners?: readonly string[];
  /** Team identities used to label an envelope. Unset reads the owner policy file. */
  teamIdentities?: readonly { channel: string; id: string }[];
  deliver?: (attempt: SendAttempt) => Promise<DeliverResult>;
  adapters?: Partial<Record<ChannelId, ChannelAdapter>>;
  linkedin?: LinkedInConnector;
  /** Skip the router when the caller already chose. Tests use this. */
  lane?: { lane: string | null; reason: string };
}

export interface CommsRunReport {
  ok: true;
  schema: 'comms-agent.run.v1';
  role: typeof COMMS_AGENT_ROLE.id;
  parentRole: typeof COMMS_AGENT_ROLE.parentRole;
  lane: string | null;
  laneReason: string;
  grokRequired: false;
  triage: { kept: number; archived: number; drafted: number; deleted: 0 };
  /** One entry per inbox message the pass classified — id, mail class and
   * the scrubbed one-line summary — so the report says which mail was kept,
   * archived or drafted, not only how many. */
  summaries: TriageSummary[];
  sends: Array<{ transport: CommsTransport; recipient: string; status: DeliverResult['status']; reason: string }>;
}

const EMAIL = /^[^\s@,;<>]+@[^\s@,;<>]+$/;

function isChannelId(value: string): value is ChannelId {
  return (CHANNEL_IDS as readonly string[]).includes(value);
}

/** True when the recipient is not an explicit team identity on that channel. */
export function envelopeExternal(transport: string, recipient: string, team: readonly { channel: string; id: string }[]): boolean {
  const id = recipient.trim();
  return !team.some(member => member.channel === transport && member.id === id);
}

function envelope(attempt: SendAttempt, channel: ChannelId, team: readonly { channel: string; id: string }[]) {
  return {
    id: `comms-${createHash('sha256').update(`${channel}\n${attempt.recipient}\n${attempt.text}`).digest('hex').slice(0, 32)}`,
    from: 'comms',
    to: attempt.recipient,
    priority: 'P2' as const,
    ttl: 60_000,
    body: { kind: 'comms-reply', text: attempt.text },
    channel,
    channel_ref: 'comms-agent',
    sender: { agent_id: 'comms', vendor: 'phantom', human: false, team: true },
    external: envelopeExternal(channel, attempt.recipient, team),
    origin_bridge: 'comms-agent',
  };
}

function teamFrom(options: CommsRunOptions): readonly { channel: string; id: string }[] {
  if (options.teamIdentities !== undefined) return options.teamIdentities;
  try { return readLocalSendPolicy().teamIdentities; }
  catch { return []; }
}

export function defaultDeliver(options: CommsRunOptions): (attempt: SendAttempt) => Promise<DeliverResult> {
  return async attempt => {
    if (attempt.transport === 'linkedin') {
      const connector = options.linkedin;
      const mode: LinkedInMode = attempt.linkedinMode ?? 'unspecified';
      if (!connector || connector.mode !== mode) {
        return { status: 'drafted', reason: 'No sanctioned LinkedIn connector is registered.' };
      }
      const stopped = halted(options);
      if (stopped) return stopped;
      return connector.deliver(attempt);
    }
    if (!isChannelId(attempt.transport)) return { status: 'drafted', reason: 'No channel adapter is available.' };
    const adapter = options.adapters?.[attempt.transport] ?? getChannelAdapter(attempt.transport);
    if (!adapter || adapter.id !== attempt.transport) return { status: 'drafted', reason: 'No channel adapter is available.' };
    const stopped = halted(options);
    if (stopped) return stopped;
    return adapter.deliver(envelope(attempt, attempt.transport, teamFrom(options)));
  };
}

function draftId(attempt: SendAttempt): string {
  return `c-${createHash('sha256').update(`${attempt.transport}\n${attempt.recipient}\n${attempt.text}`).digest('hex').slice(0, 16)}`;
}

async function rememberDraft(runsDir: string, attempt: SendAttempt, at: string, messageId: string): Promise<void> {
  const draft: CommsDraft = {
    id: draftId(attempt),
    status: 'pending',
    transport: attempt.transport,
    recipient: attempt.recipient.trim(),
    subject: attempt.subject?.slice(0, 300) || (attempt.transport === 'email' ? 'Reply' : `${attempt.transport} reply`),
    body: attempt.text,
    messageId,
    createdAt: at,
  };
  // One pending record per unique reply: a repeated pass over the same kept
  // message must not append a second draft or owner notice. A 'sent' record
  // does not block a fresh pending draft for the same reply.
  const recorded = (await listDrafts(runsDir)).drafts;
  if (!recorded.some(row => row.id === draft.id && row.status === 'pending')) {
    await appendDraft(runsDir, draft);
    await appendOwnerNotice(runsDir, {
      at, kind: 'draft', draftId: draft.id, transport: draft.transport, recipient: draft.recipient,
    });
  }
  if (draft.transport === 'email' && EMAIL.test(draft.recipient)) {
    try {
      await createDraft({
        to: draft.recipient,
        subject: draft.subject,
        body: draft.body,
        source: `comms-agent:${draft.id}`,
      }, runsDir);
    } catch { /* The Comms draft and owner-thread notice still stand. */ }
  }
}

/**
 * A delivered reply resolves its draft record. Bookkeeping never rewrites a
 * completed send: a store failure leaves the pending record visible rather
 * than reporting a sent reply as failed. Every delivered reply leaves a
 * 'sent' record — a reply that was never pending gets one too — so a later
 * pass over the same kept message resolves it without resending.
 */
async function resolveSentDraft(runsDir: string, attempt: SendAttempt, at: string, messageId: string): Promise<void> {
  try {
    const id = draftId(attempt);
    const recorded = (await listDrafts(runsDir)).drafts.find(row => row.id === id);
    if (recorded?.status === 'sent') return;
    const draft: CommsDraft = recorded ?? {
      id,
      status: 'pending',
      transport: attempt.transport,
      recipient: attempt.recipient.trim(),
      subject: attempt.subject?.slice(0, 300) || (attempt.transport === 'email' ? 'Reply' : `${attempt.transport} reply`),
      body: attempt.text,
      messageId,
      createdAt: at,
    };
    await appendDraft(runsDir, { ...draft, status: 'sent', resolvedAt: at });
  } catch { /* See above: the send already happened. */ }
}

function gate(options: CommsRunOptions): { kill: KillState; paused: boolean } {
  return {
    kill: (options.kill ?? readKillState)(),
    paused: (options.paused ?? readPauseState)(),
  };
}

function halted(options: CommsRunOptions): DeliverResult | null {
  const now = gate(options);
  if (now.kill !== 'inactive') return { status: 'refused', reason: 'KILL halts all sends.' };
  if (now.paused) return { status: 'refused', reason: 'Communications are paused.' };
  return null;
}

async function approvalsFor(options: CommsRunOptions): Promise<OwnerApprovals | DeliverResult> {
  if ((options.approvalsSource ?? 'owner-file') !== 'injected') {
    if (options.approvals !== undefined || options.owners !== undefined) {
      return { status: 'refused', reason: 'Approval overrides are refused.' };
    }
    return readOwnerApprovals();
  }
  return { approvals: [...(options.approvals ?? [])], owners: [...(options.owners ?? [])], accepted: true, reason: 'ok' };
}

export async function executeSend(
  attempt: SendAttempt,
  options: CommsRunOptions & { messageId?: string },
): Promise<DeliverResult> {
  const loaded = await approvalsFor(options);
  if ('status' in loaded) return loaded;
  if (!loaded.accepted && loaded.reason !== 'missing' && loaded.reason !== 'malformed') {
    return { status: 'refused', reason: 'Standing approvals file is not a private owner file.' };
  }
  const at = (options.now ?? (() => new Date().toISOString()))();
  const decision = decideSend(attempt, { ...gate(options), approvals: loaded.approvals });
  if (decision.status !== 'sent') {
    if (decision.status === 'drafted') await rememberDraft(options.runsDir, attempt, at, options.messageId ?? attempt.recipient);
    return decision;
  }
  const freshApprovals = (options.approvalsSource ?? 'owner-file') === 'injected' ? loaded : await readOwnerApprovals();
  if ('accepted' in freshApprovals && !freshApprovals.accepted && freshApprovals.reason !== 'missing' && freshApprovals.reason !== 'malformed') {
    return { status: 'refused', reason: 'Standing approvals file is not a private owner file.' };
  }
  const lastGate = gate(options);
  const confirmed = decideSend(attempt, { ...lastGate, approvals: freshApprovals.approvals });
  if (confirmed.status !== 'sent') {
    if (confirmed.status === 'drafted') await rememberDraft(options.runsDir, attempt, at, options.messageId ?? attempt.recipient);
    return confirmed;
  }
  const deliver = options.deliver ?? defaultDeliver(options);
  let outcome: DeliverResult;
  try {
    outcome = await deliver(attempt);
  } catch {
    outcome = { status: 'drafted', reason: 'Delivery outcome unknown; reconcile before retry.' };
  }
  if (outcome.status !== 'sent') {
    if (outcome.status === 'drafted') await rememberDraft(options.runsDir, attempt, at, options.messageId ?? attempt.recipient);
    return outcome;
  }
  // The 'sent' draft record is the per-reply delivery evidence a later pass
  // dedupes on, so it lands before the audit append. A send-log store failure
  // is bookkeeping too: it cannot rewrite a completed send, and throwing here
  // would leave the reply pending and resend it on the next pass.
  await resolveSentDraft(options.runsDir, attempt, at, options.messageId ?? attempt.recipient);
  try {
    await appendSendLog(options.runsDir, {
      at,
      transport: attempt.transport,
      recipient: attempt.recipient.trim(),
      credentialHandle: attempt.credentialHandle ?? null,
      result: 'sent',
    });
  } catch { /* See above: the send already happened. */ }
  return outcome;
}

export async function runCommsAgent(options: CommsRunOptions): Promise<CommsRunReport> {
  if ((options.approvalsSource ?? 'owner-file') !== 'injected' && (options.approvals !== undefined || options.owners !== undefined)) {
    throw new Error('Approval overrides are refused.');
  }
  // Loaded on demand: route.ts pulls the whole task router (~370 modules) and
  // status/inbox readers import this file without ever routing a lane.
  const lane = options.lane ?? (await import('./route.js')).routeCommsLane(options.lanes ?? []);
  const config = (options.approvalsSource ?? 'owner-file') === 'injected'
    ? { approvals: options.approvals ?? [], owners: [...(options.owners ?? [])], accepted: true, reason: 'ok' as const }
    : await readOwnerApprovals();
  const inbox = await readInbox(options.runsDir);
  const triage = triageInbox(inbox.messages, config.owners);
  for (const message of triage.archived) {
    await appendArchive(options.runsDir, inbox.rows.find(row => row.id === message.id) ?? { ...message });
  }
  await writeInbox(options.runsDir, triage.kept, inbox.rows);
  // A draft already marked sent — by an approved pass or an earlier run —
  // resolves its message without another delivery attempt; the sent record
  // is the only per-reply delivery evidence this store keeps. The read's
  // `skipped` count is the coverage behind that evidence: a damaged
  // drafts.jsonl row could be the 'sent' mark a reply dedupes on, so a
  // journal that cannot be fully read never authorizes a fresh delivery
  // attempt — an unverified reply waits for a clean pass rather than risk
  // a second send to a recipient the owner already answered.
  const draftsStore = await listDrafts(options.runsDir);
  const sentDraftIds = new Set(draftsStore.drafts
    .filter(draft => draft.status === 'sent').map(draft => draft.id));
  const resolved = new Set<string>();
  const sends: CommsRunReport['sends'] = [];
  for (const draft of triage.drafts) {
    const attempt: SendAttempt = {
      transport: draft.transport,
      recipient: draft.recipient,
      subject: draft.subject,
      text: draft.body,
      ...(draft.transport === 'linkedin' ? { linkedinMode: 'official-api' as const } : {}),
    };
    if (sentDraftIds.has(draftId(attempt))) {
      resolved.add(draft.messageId);
      sends.push({ transport: attempt.transport, recipient: attempt.recipient, status: 'sent', reason: 'Reply already delivered; resolved without resending.' });
      continue;
    }
    if (draftsStore.skipped > 0) {
      sends.push({
        transport: attempt.transport,
        recipient: attempt.recipient,
        status: 'refused',
        reason: 'Drafts journal has unreadable rows; reply delivery state is unproven.',
      });
      continue;
    }
    const outcome = await executeSend(attempt, {
      ...options,
      approvals: options.approvalsSource === 'injected' ? config.approvals : undefined,
      owners: options.approvalsSource === 'injected' ? config.owners : undefined,
      messageId: draft.messageId,
    });
    sends.push({ transport: attempt.transport, recipient: attempt.recipient, status: outcome.status, reason: outcome.reason });
    if (outcome.status === 'sent') {
      resolved.add(draft.messageId);
      // The sent mark lands inside executeSend, but this pass's snapshot
      // predates it: without the add, a second inbox row drafting the same
      // unique reply would deliver it again before the pass ends.
      sentDraftIds.add(draftId(attempt));
    }
  }
  // A delivered reply answers its message: the row moves to the archive —
  // nothing is deleted — and leaves the pending inbox, so `status` depth
  // counts only mail still awaiting a reply and no later pass resends it.
  if (resolved.size > 0) {
    for (const message of triage.kept) {
      if (resolved.has(message.id)) {
        await appendArchive(options.runsDir, inbox.rows.find(row => row.id === message.id) ?? { ...message });
      }
    }
    await writeInbox(options.runsDir, triage.kept.filter(message => !resolved.has(message.id)), inbox.rows);
  }
  const report: CommsRunReport = {
    ok: true,
    schema: 'comms-agent.run.v1',
    role: COMMS_AGENT_ROLE.id,
    parentRole: COMMS_AGENT_ROLE.parentRole,
    lane: lane.lane,
    laneReason: lane.reason,
    grokRequired: false,
    triage: {
      kept: triage.kept.filter(message => !resolved.has(message.id)).length,
      archived: triage.archived.length + resolved.size,
      drafted: sends.filter(send => send.status === 'drafted').length,
      deleted: 0,
    },
    summaries: triage.summaries,
    sends,
  };
  // The run journal is the pass's own audit record: `status` reads it to say
  // when the role last completed a pass. Like the send log, a bookkeeping
  // failure cannot rewrite a completed pass — the work already happened —
  // so the append is best-effort and the report still returns.
  const record: CommsRunRecord = {
    at: (options.now ?? (() => new Date().toISOString()))(),
    schema: report.schema,
    lane: report.lane,
    laneReason: report.laneReason,
    triage: report.triage,
    sends: report.sends,
    summaries: report.summaries,
  };
  try { await appendRunRecord(options.runsDir, record); }
  catch { /* See above: bookkeeping never rewrites a completed pass. */ }
  return report;
}

/** One completed pass as the journal reads report it — the projection
 * `status.lastRun.run` serves and `runs` pages, so the newest record and the
 * history page can never disagree about what a pass did. `summaries` is null
 * on records written before the field existed — those passes recorded counts
 * only, so the decisions are unknown, never reported as none. */
export interface CommsRunSummary {
  at: string;
  lane: string | null;
  laneReason: string;
  kept: number;
  archived: number;
  drafted: number;
  sendOutcomes: { sent: number; drafted: number; refused: number };
  summaries: TriageSummary[] | null;
}

/** Project one verified run record to the summary every journal read serves. */
function commsRunSummary(record: CommsRunRecord): CommsRunSummary {
  const sendOutcomes = { sent: 0, drafted: 0, refused: 0 };
  for (const send of record.sends) sendOutcomes[send.status] += 1;
  return {
    at: record.at,
    lane: record.lane,
    laneReason: record.laneReason,
    kept: record.triage.kept,
    archived: record.triage.archived,
    drafted: record.triage.drafted,
    sendOutcomes,
    summaries: record.summaries ?? null,
  };
}

/**
 * The standing-approvals trust verdict a read reports — the same projection
 * `commsStatus` serves and `commsInbox` now carries beside its per-message
 * `class`, so the two surfaces can never disagree about the owner file.
 * `accepted`/`reason` are the file's own verdict and the counts are the
 * verified config entries; recipients and owners are handles and never
 * leave the file. `accepted` true means the owner set is proven — a parsed
 * file (`ok`) or a verified-absent one (`missing`, which proves no owner is
 * configured); false means the file is present but untrusted or malformed,
 * so the empty owner list a classification used is a degraded answer, not
 * a proven one.
 */
export interface CommsStandingApprovals {
  accepted: boolean;
  reason: ApprovalsReason;
  approvalCount: number;
  ownerCount: number;
}

/** Project one `readOwnerApprovals` result to the verdict reads report. */
function standingApprovalsVerdict(found: OwnerApprovals): CommsStandingApprovals {
  return { accepted: found.accepted, reason: found.reason,
    approvalCount: found.approvals.length, ownerCount: found.owners.length };
}

/**
 * The tolerant read every comms surface applies to a `commsStatus`
 * standing-approvals field it did not produce itself — the bus-status
 * probe's commsAgent section and comms diagnose both project the same
 * owner-file verdict, so the coercion lives beside the type it guards:
 * a value that is not the contract shape reports null (unknown), never
 * a half-shape passed off as the file's answer.
 */
export function commsApprovals(value: unknown): CommsStandingApprovals | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const verdict = value as Record<string, unknown>;
  const safeCount = (entry: unknown): number | null =>
    typeof entry === 'number' && Number.isSafeInteger(entry) && entry >= 0 ? entry : null;
  const approvalCount = safeCount(verdict.approvalCount);
  const ownerCount = safeCount(verdict.ownerCount);
  if (typeof verdict.accepted !== 'boolean' || typeof verdict.reason !== 'string'
      || approvalCount === null || ownerCount === null) return null;
  return { accepted: verdict.accepted, reason: verdict.reason as CommsStandingApprovals['reason'],
    approvalCount, ownerCount };
}

export async function commsStatus(runsDir: string, deps: {
  /** Standing-approvals reader seam; default reads the fixed owner file. */
  readApprovals?: () => Promise<OwnerApprovals>;
} = {}): Promise<{
  ok: true;
  schema: 'comms-agent.status.v1';
  role: typeof COMMS_AGENT_ROLE;
  kill: KillState;
  paused: boolean;
  /** Pending inbox messages still awaiting triage; null when the inbox file
   * cannot be read — an unreadable store is unknown, never an empty inbox. */
  inbox: number | null;
  /** Pending drafts; null when the drafts log cannot be read. */
  drafts: number | null;
  /** Completed sends logged; null when the send log cannot be read. */
  sendsLogged: number | null;
  /** Owner-thread draft notices journaled — one per unique drafted reply;
   * null when the notice journal cannot be read. */
  ownerNotices: number | null;
  /** Verified resolved-mail records the archive journal retains — the same
   * `archived` depth `phm comms-agent archive` reports unfiltered; null
   * when the archive cannot be read. */
  archived: number | null;
  /** Registered channel adapters; null when the registry cannot be read. */
  adapters: string[] | null;
  /** Standing-approvals file trust verdict — the same read `run` applies
   * before any send. `approvalCount`/`ownerCount` count config entries only;
   * recipients and owners are handles and never leave the file. Null when the
   * owner file cannot be read at all — the verdict is unknown, never guessed. */
  standingApprovals: CommsStandingApprovals | null;
  /** The last pass that completed, from the run journal `run` appends to.
   * `source` is 'missing' when no pass ever completed (a verified-empty
   * journal), 'available' when a record was read, and 'unavailable' when the
   * journal cannot be read or holds no readable record — a pass may have run,
   * the answer is unknown, never reported as never-ran. `run` is null unless
   * source is 'available'. A pass that failed mid-flight appends nothing, so
   * a stale `at` is itself the signal that passes are not completing.
   * `summaries` carries the pass's per-message triage decisions; it is null
   * on records written before the field existed — those passes recorded
   * counts only, so the decisions are unknown, never reported as none. */
  lastRun: {
    source: 'missing' | 'available' | 'unavailable';
    run: CommsRunSummary | null;
  };
  /** Damaged records each tolerant append-only store skipped while the
   * counts above were read — `drafts` (drafts.jsonl), `sendLog`
   * (send-log.jsonl), `runJournal` (runs.jsonl), `ownerNotices`
   * (owner-thread.jsonl) and `archive` (archive.jsonl). A nonzero count
   * means the matching count covers verified rows only — a floor, never
   * the complete store; null when that store could not be read at all
   * (its count is already null — unknown stays unknown). The archive's
   * damaged rows matter twice over: they thin the `archived` depth and,
   * because intake dedupes against the same journal's ids, a skipped row
   * can hide an archived id and let resolved mail re-enter the pending
   * inbox — so its coverage belongs on this read beside the others. */
  skipped: { drafts: number | null; sendLog: number | null; runJournal: number | null; ownerNotices: number | null; archive: number | null };
}> {
  const [inbox, draftsRead, sendLogRead, ownerNoticesRead, archiveRead, approvals, journal] = await Promise.all([
    readInbox(runsDir).then(read => read.messages.length).catch(() => null),
    listDrafts(runsDir).then(read => ({
      count: read.drafts.filter(draft => draft.status === 'pending').length,
      skipped: read.skipped,
    })).catch(() => null),
    readSendLog(runsDir).then(read => ({ count: read.entries.length, skipped: read.skipped })).catch(() => null),
    readOwnerNotices(runsDir).then(read => ({ count: read.notices.length, skipped: read.skipped })).catch(() => null),
    readArchive(runsDir).then(read => ({ count: read.messages.length, skipped: read.skipped })).catch(() => null),
    (deps.readApprovals ?? readOwnerApprovals)().then(standingApprovalsVerdict).catch(() => null),
    readRunJournal(runsDir).then(read => {
      const skipped = read.skipped;
      if (read.status === 'missing') return { source: 'missing' as const, run: null, skipped };
      if (read.record === null) return { source: 'unavailable' as const, run: null, skipped };
      return { source: 'available' as const, run: commsRunSummary(read.record), skipped };
    }).catch(() => ({ source: 'unavailable' as const, run: null, skipped: null as number | null })),
  ]);
  let adapters: string[] | null = null;
  try { adapters = listChannelRegistry().filter(row => row.adapterRegistered).map(row => row.id); }
  catch { adapters = null; }
  return {
    ok: true,
    schema: 'comms-agent.status.v1',
    role: COMMS_AGENT_ROLE,
    kill: readKillState(),
    paused: readPauseState(),
    inbox,
    drafts: draftsRead?.count ?? null,
    sendsLogged: sendLogRead?.count ?? null,
    ownerNotices: ownerNoticesRead?.count ?? null,
    archived: archiveRead?.count ?? null,
    adapters,
    standingApprovals: approvals,
    lastRun: { source: journal.source, run: journal.run },
    skipped: {
      drafts: draftsRead?.skipped ?? null,
      sendLog: sendLogRead?.skipped ?? null,
      runJournal: journal.skipped,
      ownerNotices: ownerNoticesRead?.skipped ?? null,
      archive: archiveRead?.skipped ?? null,
    },
  };
}

/** Status slices the drafts read can select; the default stays `pending`. */
export const COMMS_DRAFT_STATUSES = ['pending', 'sent', 'all'] as const;
export type CommsDraftStatusFilter = (typeof COMMS_DRAFT_STATUSES)[number];

/** Longest `--contains` needle the drafts read accepts; the subject/body text it matches is already bounded far shorter. */
export const COMMS_DRAFTS_CONTAINS_MAX = 512;
/** Longest `--to` recipient the drafts read accepts — the send policy's own recipient bound. */
export const COMMS_DRAFTS_TO_MAX = 256;
/** Largest page `--limit` returns — the unified inbox's own item cap. */
export const COMMS_DRAFTS_LIMIT_MAX = 200;

export interface CommsDraftsFilter {
  /** `pending` (default) lists only owner approvals; `sent` lists delivered
   * replies with their `resolvedAt`; `all` lists both. */
  status?: CommsDraftStatusFilter;
  /** Narrow to one transport (`email`, `imessage`, `linkedin`, `bus`,
   * `slack`, `telegram`, `handoff`). */
  transport?: CommsTransport;
  /** Keep only drafts addressed to this exact recipient — the same exact
   * transport+recipient pairing standing approvals apply, never a
   * case-folded or substring match. */
  to?: string;
  /** Keep only drafts whose scrubbed subject or body carries the needle as a
   * case-insensitive substring; whitespace collapses on both sides so a
   * phrase typed across a line break still finds its draft. Transport,
   * recipient, ids and timestamps are not search text — `transport`, `to`,
   * `id`, `since` and `before` cover those. */
  contains?: string;
  /** Keep only drafts whose `createdAt` stamp is at or after this epoch ms;
   * `before` is the exclusive upper bound, composing into one
   * [since, before) window on when the reply was drafted — never on
   * `resolvedAt`, which only a sent record carries. A record whose
   * `createdAt` does not parse can prove no window membership, so it drops
   * out under either bound rather than guessing a time. */
  since?: number;
  before?: number;
  /** Keep only the draft whose id strictly equals this value. */
  id?: string;
  /** Keep only drafts answering this exact inbox message id — the
   * `messageId` citation every draft records for its source mail, so "is
   * this pending message already drafted" is one filtered read rather
   * than a full-store match on the citation. Strict equality on the
   * stored value, never a substring or a case-folded match. */
  messageId?: string;
  /** Cap the returned page, oldest first; `matched` still reports the true
   * filtered total. */
  limit?: number;
}

export interface CommsDraftsResult {
  ok: true;
  drafts: CommsDraft[];
  /** The true filtered total before `limit` clipped the page — verified
   * records only; `skipped` qualifies the coverage behind it. */
  matched: number;
  truncated: boolean;
  /** Damaged drafts.jsonl rows the tolerant fold skipped while reading —
   * the verified count, 0 on a clean or absent log, so a partial read never
   * passes as the complete store. */
  skipped: number;
}

/**
 * The `--contains` verdict for one draft: the scrubbed subject and body —
 * the only free-text fields a draft carries — lowercased with whitespace
 * collapsed like every shared `--contains` haystack, so a secret-shaped
 * value stays unfindable even though it sits in the stored record.
 */
function commsDraftContainsMatch(draft: CommsDraft, needle: string): boolean {
  return scrubSecrets(`${draft.subject}\n${draft.body}`)
    .toLowerCase().replace(/\s+/g, ' ').includes(needle);
}

/**
 * The `--contains` verdict for one inbox message: the scrubbed sender,
 * subject and body lowercased with whitespace collapsed — the same haystack
 * rule `commsDraftContainsMatch` and every bus `--contains` read apply, so
 * a secret-shaped value stays unfindable even though it sits in the stored
 * record the excerpt contract never returns, and a phrase typed across a
 * line break still finds its message.
 */
function commsInboxContainsMatch(message: InboxMessage, needle: string): boolean {
  return scrubSecrets(`${message.from}\n${message.subject}\n${message.body}`)
    .toLowerCase().replace(/\s+/g, ' ').includes(needle);
}

/**
 * The normalized form of a `contains` filter value: lowercase, whitespace
 * collapsed, trimmed — the same fold `busReadContainsNeedle` applies. An
 * absent or blank needle matches everything.
 */
function commsContainsNeedle(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const needle = value.toLowerCase().replace(/\s+/g, ' ').trim();
  return needle === '' ? undefined : needle;
}

export async function commsDrafts(runsDir: string, filter: CommsDraftsFilter = {}): Promise<CommsDraftsResult> {
  const status = filter.status ?? 'pending';
  const to = filter.to?.trim();
  const needle = commsContainsNeedle(filter.contains);
  const hasWindow = filter.since !== undefined || filter.before !== undefined;
  const store = await listDrafts(runsDir);
  const matched = store.drafts.filter(draft => {
    if (status !== 'all' && draft.status !== status) return false;
    if (filter.transport !== undefined && draft.transport !== filter.transport) return false;
    if (to !== undefined && to !== '' && draft.recipient !== to) return false;
    if (needle !== undefined && !commsDraftContainsMatch(draft, needle)) return false;
    if (filter.id !== undefined && draft.id !== filter.id) return false;
    if (filter.messageId !== undefined && draft.messageId !== filter.messageId) return false;
    if (hasWindow) {
      const created = Date.parse(draft.createdAt);
      if (!Number.isFinite(created)
          || (filter.since !== undefined && created < filter.since)
          || (filter.before !== undefined && created >= filter.before)) return false;
    }
    return true;
  });
  const limit = filter.limit;
  const page = limit === undefined ? matched : matched.slice(0, Math.max(0, limit));
  return { ok: true, drafts: page, matched: matched.length, truncated: page.length < matched.length, skipped: store.skipped };
}

/** One pending inbox message as the read reports it: routing identity, the
 * triage class a pass would file it under, and a scrubbed body excerpt —
 * never the stored body itself. */
export interface CommsInboxMessage {
  id: string;
  transport: CommsTransport;
  from: string;
  subject: string;
  /** The class `run`'s triage assigns with the owners the standing-approvals
   * file names — the same classification a pass applies before keeping or
   * archiving the message. */
  class: MailClass;
  labels: readonly string[];
  /** The feeder's `receivedAt` stamp verbatim when it parses as a date —
   * the same value the `since`/`before` window filters on — or null when
   * the message carries no stamp or one that cannot be read as a time.
   * Null is unknown, never an invented timestamp. */
  receivedAt: string | null;
  /** Whitespace-flattened, secret-scrubbed opening of the body — enough to
   * judge the mail at a glance, never the stored body. */
  excerpt: string;
}

/** Longest `--from` sender the inbox read accepts — the stored `from`
 * field's own bound in the inbox document parser, the same 256-character
 * ceiling `--to` keeps on a draft's recipient. */
export const COMMS_INBOX_FROM_MAX = 256;

export interface CommsInboxFilter {
  /** Narrow to one transport (`email`, `imessage`, `linkedin`, `bus`,
   * `slack`, `telegram`, `handoff`). */
  transport?: CommsTransport;
  /** Keep only messages triage files under this class. */
  class?: MailClass;
  /** Keep only messages whose sender strictly equals this value — the
   * same trimmed `from` identity `classifyMessage` consults for the
   * owner/person split, matched exactly like drafts' `to` recipient:
   * never a case-folded or substring match, so `--from` and `--contains`
   * answer different questions. The document parser already canonicalizes
   * `from` to its trimmed form on the message and the stored row — the
   * same rule `id` keeps — and this read trims once more so a message
   * built without the parser still matches the identity it names; a
   * message with an empty sender never matches a non-empty `from`. */
  from?: string;
  /** Keep only the message whose id strictly equals this value — the same
   * exact-id match `drafts --id` and every bus read's `--id` apply, so an
   * agent holding a cited message id (a run's `summaries`, an owner
   * notice, a draft's `messageId`) re-resolves exactly that message in one
   * read rather than dumping the whole pending store. Strict equality on
   * the canonical trimmed id, never a substring or a case-folded match. */
  id?: string;
  /** Keep only messages whose scrubbed sender, subject and body carry the
   * needle as a case-insensitive substring — the same rule `drafts
   * --contains` applies: whitespace collapses on both sides so a phrase
   * typed across a line break still finds its message, and a secret-shaped
   * value stays unfindable even though it sits in the stored record the
   * excerpt contract never returns. */
  contains?: string;
  /** Keep only messages whose feeder-recorded `receivedAt` stamp parses to
   * at or after this epoch ms; `before` is the exclusive upper bound,
   * composing into one [since, before) window on when the mail arrived —
   * the same rule `drafts --since`/`--before` applies to `createdAt`. A
   * message carrying no `receivedAt`, or one whose stamp does not parse as
   * a date, can prove no window membership, so it drops out under either
   * bound rather than guessing a time — unknown stays out, never counted
   * as recent or old. */
  since?: number;
  before?: number;
  /** Cap the returned page; `pending` still reports the store's full depth
   * and `matched` the filtered total before the cap, so a clipped page
   * never passes a truncated slice off as the whole filtered view. */
  limit?: number;
}

export interface CommsInboxResult {
  ok: true;
  schema: 'comms-agent.inbox.v1';
  pending: number;
  matched: number;
  truncated: boolean;
  /** The standing-approvals verdict the per-message `class` was computed
   * under — the same `readOwnerApprovals` read `run`'s triage and `status`
   * apply, so inbox, run and status can never disagree about the owner
   * file. `accepted` true means the owner set is proven (a parsed file, or
   * a verified-absent one which proves no owner is configured); false means
   * the file is present but untrusted or malformed, so the empty owner list
   * `class` used is a degraded answer — 'owner' and 'person' cannot be told
   * apart and `--class owner` matching nothing means "owner set unknown",
   * never "no owner mail". Null means the owner file could not be read at
   * all — the verdict is unknown, never guessed. */
  standingApprovals: CommsStandingApprovals | null;
  messages: CommsInboxMessage[];
}

const INBOX_EXCERPT_MAX = 280;

function inboxExcerpt(body: string): string {
  const flat = scrubSecrets(body).replace(/\s+/g, ' ').trim();
  return flat.length > INBOX_EXCERPT_MAX ? `${flat.slice(0, INBOX_EXCERPT_MAX - 1)}…` : flat;
}

/**
 * The filter verdict every message read shares — `inbox` over the pending
 * store and `archive` over the resolved journal apply the identical rule,
 * so a `--transport`/`--class`/`--from`/`--id`/`--contains`/window/`--limit`
 * value can never mean something different on the two surfaces. `class`
 * matches the live classification the caller computed, never a stored
 * label — archive rows keep no class of their own.
 */
function commsInboxMessageMatcher(filter: CommsInboxFilter): (message: InboxMessage, mailClass: MailClass) => boolean {
  const needle = commsContainsNeedle(filter.contains);
  const from = filter.from?.trim();
  const hasWindow = filter.since !== undefined || filter.before !== undefined;
  return (message, mailClass) => {
    if (filter.transport !== undefined && message.transport !== filter.transport) return false;
    if (filter.class !== undefined && mailClass !== filter.class) return false;
    if (from !== undefined && from !== '' && message.from.trim() !== from) return false;
    if (filter.id !== undefined && message.id !== filter.id) return false;
    if (needle !== undefined && !commsInboxContainsMatch(message, needle)) return false;
    if (hasWindow) {
      const received = message.receivedAt === undefined ? NaN : Date.parse(message.receivedAt);
      if (!Number.isFinite(received)
          || (filter.since !== undefined && received < filter.since)
          || (filter.before !== undefined && received >= filter.before)) return false;
    }
    return true;
  };
}

/** Project one classified message to the row every message read serves —
 * the same scrubbed, body-free shape on `inbox` and `archive`. */
function commsInboxMessageRow(message: InboxMessage, mailClass: MailClass): CommsInboxMessage {
  return {
    id: message.id,
    transport: message.transport,
    from: message.from,
    subject: scrubSecrets(message.subject),
    class: mailClass,
    labels: (message.labels ?? []).map(label => scrubSecrets(label)),
    receivedAt: message.receivedAt !== undefined && !Number.isNaN(Date.parse(message.receivedAt))
      ? message.receivedAt : null,
    excerpt: inboxExcerpt(message.body),
  };
}

/**
 * The pending inbox read `status` only counts: every message still awaiting
 * triage, classified exactly as `run` would file it — same inbox document,
 * same owner file, same `classifyMessage`. `pending` is the store's depth
 * before the filter and `matched` the filtered total before `limit` clips
 * the page, with `truncated` marking a clipped page — the same honest-
 * truncation pair `commsDrafts` reports, so a `--limit` page can never pass
 * a slice off as the whole filtered view. An absent inbox file is a
 * verified-empty read, and an unreadable or malformed one throws like every
 * other private store read — unknown stays an error, never an empty list.
 * The page scrubs subject, labels and the excerpt; the stored body is not
 * returned, and `contains` searches only the same scrubbed sender, subject
 * and body text — never the raw record — under the shared
 * whitespace-collapsed `--contains` rule. `since`/`before` window the
 * feeder's `receivedAt` stamp under the same `[since, before)` rule
 * `commsDrafts` keeps on `createdAt` — a message with no stamp or one
 * that does not parse as a date proves no membership and stays out, so a
 * store of unstamped mail answers an honest empty page under a window,
 * never a guessed one. `standingApprovals` reports the
 * trust verdict the `class` field was computed under — the same owner-file
 * read `status` surfaces — so a `person` that could really be `owner`
 * (untrusted or unreadable owner file) is marked degraded rather than
 * passed off as a proven classification.
 */
export async function commsInbox(
  runsDir: string,
  deps: { readApprovals?: () => Promise<OwnerApprovals> } = {},
  filter: CommsInboxFilter = {},
): Promise<CommsInboxResult> {
  // The owner file grounds only the owner-vs-person split; bulk, bot and
  // unknown classes never consult it. An unreadable owner file therefore
  // degrades the verdict to null — the same rule `commsStatus` keeps —
  // rather than failing the whole mail listing over metadata it cannot
  // prove, and classification falls back to the empty owner set a pass
  // would apply, marked unproven.
  const approvals = await (deps.readApprovals ?? readOwnerApprovals)().catch(() => null);
  const owners = approvals?.owners ?? [];
  const { messages } = await readInbox(runsDir);
  const matches = commsInboxMessageMatcher(filter);
  const matched = messages
    .map(message => ({ message, mailClass: classifyMessage(message, owners) }))
    .filter(({ message, mailClass }) => matches(message, mailClass));
  const page = filter.limit !== undefined && Number.isInteger(filter.limit) && filter.limit > 0
    ? matched.slice(0, filter.limit)
    : matched;
  return {
    ok: true,
    schema: 'comms-agent.inbox.v1',
    pending: messages.length,
    matched: matched.length,
    truncated: page.length < matched.length,
    standingApprovals: approvals === null ? null : standingApprovalsVerdict(approvals),
    messages: page.map(({ message, mailClass }) => commsInboxMessageRow(message, mailClass)),
  };
}

/** The archive read's filter is the inbox read's own set — archive rows are
 * the same inbox-message records `run` resolved into `archive.jsonl`, so
 * transport, class, from, id, contains, the receivedAt window and limit mean
 * exactly what they mean on `inbox`. */
export type CommsArchiveFilter = CommsInboxFilter;

export interface CommsArchiveResult {
  ok: true;
  schema: 'comms-agent.archive.v1';
  /** Verified archive records — resolved mail the role filed away, before
   * the filter. Rows, not unique ids: the journal lists what was appended. */
  archived: number;
  /** The true filtered total before `limit` clipped the page. */
  matched: number;
  truncated: boolean;
  /** Damaged archive.jsonl rows the tolerant fold skipped while reading —
   * the verified count, 0 on a clean or absent log, so a partial read never
   * passes as the complete resolved-mail history. */
  skipped: number;
  /** The standing-approvals verdict the per-message `class` was computed
   * under — the same contract `CommsInboxResult.standingApprovals` keeps:
   * archive rows store no class, so `class` is the live classification the
   * current owner file yields, and an untrusted or unreadable file degrades
   * the owner/person split exactly as it does on `inbox`. */
  standingApprovals: CommsStandingApprovals | null;
  messages: CommsInboxMessage[];
}

/**
 * The resolved-mail read `inbox` cannot serve: `archive.jsonl` is where a
 * pass files bulk and bot mail and where every message a delivered reply
 * answered moves — the row `inbox --id` stops resolving the moment pending
 * depth drops it. This read pages that journal newest first (append order
 * reversed, paralleling `runs[0]`/`sends[0]`) so an agent holding a cited
 * message id — a run's `summaries`, a draft's `messageId`, an owner notice —
 * re-resolves it after resolution, and "what did the role file away" is one
 * bounded read rather than a shell-out. Each row is the same
 * `CommsInboxMessage` projection `inbox` serves — id, transport, sender,
 * scrubbed subject, the live triage `class`, labels, the feeder's
 * `receivedAt` stamp (null when unproven) and a scrubbed excerpt, never the
 * stored body — because archive rows are the same inbox-message records.
 * `class` is the classification the current owner file yields, not a class
 * recorded at archive time: the row keeps none, and the run journal's
 * `summaries` carry the pass's own verdict for that. `archived` is the
 * verified row count before the filter and `matched` the filtered total
 * before `limit` clips the page, with `truncated` marking a clipped page —
 * the same honest-truncation pair `commsInbox` reports. An absent archive
 * is a verified-empty read and an unreadable or malformed one throws like
 * every other private store read — unknown stays an error, never an empty
 * list. `skipped` counts the damaged `archive.jsonl` rows the tolerant
 * fold could not use, so a torn row that could be resolved mail is named
 * rather than silently absent.
 */
export async function commsArchive(
  runsDir: string,
  deps: { readApprovals?: () => Promise<OwnerApprovals> } = {},
  filter: CommsArchiveFilter = {},
): Promise<CommsArchiveResult> {
  // The owner file grounds only the owner-vs-person split, exactly as on
  // `inbox`: an unreadable file degrades the verdict to null rather than
  // failing the whole archive listing, and classification falls back to the
  // empty owner set a pass would apply, marked unproven.
  const approvals = await (deps.readApprovals ?? readOwnerApprovals)().catch(() => null);
  const owners = approvals?.owners ?? [];
  const store = await readArchive(runsDir);
  const matches = commsInboxMessageMatcher(filter);
  const matched = [...store.messages].reverse()
    .map(message => ({ message, mailClass: classifyMessage(message, owners) }))
    .filter(({ message, mailClass }) => matches(message, mailClass));
  const page = filter.limit !== undefined && Number.isInteger(filter.limit) && filter.limit > 0
    ? matched.slice(0, filter.limit)
    : matched;
  return {
    ok: true,
    schema: 'comms-agent.archive.v1',
    archived: store.messages.length,
    matched: matched.length,
    truncated: page.length < matched.length,
    skipped: store.skipped,
    standingApprovals: approvals === null ? null : standingApprovalsVerdict(approvals),
    messages: page.map(({ message, mailClass }) => commsInboxMessageRow(message, mailClass)),
  };
}

/**
 * The one argument rule every MCP surface applies to the comms-agent
 * `drafts`, `inbox`, `archive`, `runs` and `sends` reads: `ashlr_comms_agent_drafts` /
 * `ashlr_comms_agent_inbox` / `ashlr_comms_agent_archive` /
 * `ashlr_comms_agent_runs` /
 * `ashlr_comms_agent_sends` on the native gateway and
 * `fleet_comms_agent_drafts` / `fleet_comms_agent_inbox` /
 * `fleet_comms_agent_archive` / `fleet_comms_agent_runs` /
 * `fleet_comms_agent_sends` on the isolated
 * fleet server all parse caller arguments through these functions, so a
 * value one surface accepts can never mean something different — or be
 * refused — on another, and the fleet server's parse-to-null contract and
 * the native handler's throw contract are two renderings of the same
 * verdict. `ok: false` carries the exact message the native handler threw
 * before the rule moved here; the fleet adapter maps it to `null` and the
 * server refuses the call before any store read runs. Keys outside the
 * read's own argument set are refused outright — caller roots, paths,
 * working directories and environment overrides are never arguments.
 */
export type CommsAgentArgsParse<T> = { ok: true; filter: T } | { ok: false; error: string };

const COMMS_AGENT_DRAFTS_ARG_KEYS: ReadonlySet<string> = new Set([
  'status', 'transport', 'to', 'contains', 'since', 'before', 'id', 'messageId', 'limit',
]);
const COMMS_AGENT_INBOX_ARG_KEYS: ReadonlySet<string> = new Set([
  'transport', 'class', 'from', 'id', 'contains', 'since', 'before', 'limit',
]);

/**
 * The shared `since`/`before` window rule both reads keep: each present
 * bound must be a string `parseSince` resolves — 15m, 2h, 1d, epoch ms or
 * an ISO time — landing on the filter as epoch ms. Returns the refusal
 * message, or null once both bounds are applied.
 */
function commsAgentWindow(args: Record<string, unknown>, filter: { since?: number; before?: number }): string | null {
  for (const key of ['since', 'before'] as const) {
    const raw = args[key];
    if (raw === undefined) continue;
    if (typeof raw !== 'string') return `${key} must be 15m, 2h, 1d, epoch ms or an ISO time.`;
    const resolved = parseSince(raw);
    if (resolved === null) return `${key} must be 15m, 2h, 1d, epoch ms or an ISO time.`;
    filter[key] = resolved;
  }
  return null;
}

/** Parse `ashlr_comms_agent_drafts` / `fleet_comms_agent_drafts` arguments into the `commsDrafts` filter. */
export function parseCommsAgentDraftsArgs(args: Record<string, unknown>): CommsAgentArgsParse<CommsDraftsFilter> {
  if (Object.keys(args).some(key => !COMMS_AGENT_DRAFTS_ARG_KEYS.has(key))) {
    return { ok: false, error: 'unknown argument.' };
  }
  const transport = args.transport;
  if (transport !== undefined && (typeof transport !== 'string' || !isCommsTransport(transport))) {
    return { ok: false, error: `transport must be one of: ${COMMS_TRANSPORTS.join(', ')}.` };
  }
  const to = args.to;
  if (to !== undefined && (typeof to !== 'string' || to.trim() === '' || to.length > COMMS_DRAFTS_TO_MAX)) {
    return { ok: false, error: `to must be a non-empty recipient of at most ${COMMS_DRAFTS_TO_MAX} characters.` };
  }
  const contains = args.contains;
  if (contains !== undefined && (typeof contains !== 'string' || contains.trim() === '' || contains.length > COMMS_DRAFTS_CONTAINS_MAX)) {
    return { ok: false, error: `contains must be a non-empty needle of at most ${COMMS_DRAFTS_CONTAINS_MAX} characters.` };
  }
  const id = args.id;
  if (id !== undefined && (typeof id !== 'string' || id.trim() === '' || id.length > 128)) {
    return { ok: false, error: 'id must be a non-empty draft id of at most 128 characters.' };
  }
  const messageId = args.messageId;
  if (messageId !== undefined && (typeof messageId !== 'string' || messageId.trim() === '' || messageId.length > 128)) {
    return { ok: false, error: 'messageId must be a non-empty inbox message id of at most 128 characters.' };
  }
  const limit = args.limit;
  if (limit !== undefined && (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1 || limit > COMMS_DRAFTS_LIMIT_MAX)) {
    return { ok: false, error: `limit must be an integer between 1 and ${COMMS_DRAFTS_LIMIT_MAX}.` };
  }
  const status = args.status;
  if (status !== undefined && (typeof status !== 'string' || !(COMMS_DRAFT_STATUSES as readonly string[]).includes(status))) {
    return { ok: false, error: `status must be one of: ${COMMS_DRAFT_STATUSES.join(', ')}.` };
  }
  const filter: CommsDraftsFilter = {};
  if (status !== undefined) filter.status = status as CommsDraftStatusFilter;
  if (transport !== undefined) filter.transport = transport;
  if (to !== undefined) filter.to = to.trim();
  if (contains !== undefined) filter.contains = contains;
  if (id !== undefined) filter.id = id.trim();
  if (messageId !== undefined) filter.messageId = messageId.trim();
  if (limit !== undefined) filter.limit = limit;
  const windowError = commsAgentWindow(args, filter);
  if (windowError !== null) return { ok: false, error: windowError };
  return { ok: true, filter };
}

/** Parse `ashlr_comms_agent_inbox` / `fleet_comms_agent_inbox` arguments into the `commsInbox` filter. */
export function parseCommsAgentInboxArgs(args: Record<string, unknown>): CommsAgentArgsParse<CommsInboxFilter> {
  if (Object.keys(args).some(key => !COMMS_AGENT_INBOX_ARG_KEYS.has(key))) {
    return { ok: false, error: 'unknown argument.' };
  }
  const transport = args.transport;
  if (transport !== undefined && (typeof transport !== 'string' || !isCommsTransport(transport))) {
    return { ok: false, error: 'transport must be a Comms transport.' };
  }
  const mailClass = args.class;
  if (mailClass !== undefined && (typeof mailClass !== 'string' || !(MAIL_CLASSES as readonly string[]).includes(mailClass))) {
    return { ok: false, error: `class must be one of: ${MAIL_CLASSES.join(', ')}.` };
  }
  const from = args.from;
  if (from !== undefined && (typeof from !== 'string' || from.trim() === '' || from.length > COMMS_INBOX_FROM_MAX)) {
    return { ok: false, error: `from must be a non-empty sender of at most ${COMMS_INBOX_FROM_MAX} characters.` };
  }
  const id = args.id;
  if (id !== undefined && (typeof id !== 'string' || id.trim() === '' || id.length > 128)) {
    return { ok: false, error: 'id must be a non-empty message id of at most 128 characters.' };
  }
  const contains = args.contains;
  if (contains !== undefined && (typeof contains !== 'string' || contains.trim() === '' || contains.length > COMMS_DRAFTS_CONTAINS_MAX)) {
    return { ok: false, error: 'contains must be a non-empty string.' };
  }
  const limit = args.limit;
  if (limit !== undefined && (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1 || limit > COMMS_DRAFTS_LIMIT_MAX)) {
    return { ok: false, error: `limit must be an integer between 1 and ${COMMS_DRAFTS_LIMIT_MAX}.` };
  }
  const filter: CommsInboxFilter = {};
  if (transport !== undefined) filter.transport = transport;
  if (mailClass !== undefined) filter.class = mailClass as MailClass;
  if (from !== undefined) filter.from = from.trim();
  if (id !== undefined) filter.id = id.trim();
  if (contains !== undefined) filter.contains = contains;
  if (limit !== undefined) filter.limit = limit;
  const windowError = commsAgentWindow(args, filter);
  if (windowError !== null) return { ok: false, error: windowError };
  return { ok: true, filter };
}

/** Parse `ashlr_comms_agent_archive` / `fleet_comms_agent_archive` arguments into the `commsArchive` filter — literally the inbox rule, since archive rows are the same inbox-message records and every bound means what it means on `inbox`. */
export function parseCommsAgentArchiveArgs(args: Record<string, unknown>): CommsAgentArgsParse<CommsArchiveFilter> {
  return parseCommsAgentInboxArgs(args);
}

/** Largest page `runs --limit` returns — the same cap the drafts and inbox
 * reads keep, since a run record carries a pass's full triage summaries. */
export const COMMS_RUNS_LIMIT_MAX = COMMS_DRAFTS_LIMIT_MAX;

export interface CommsRunsFilter {
  /** Keep only passes whose `at` stamp parses to at or after this epoch ms;
   * `before` is the exclusive upper bound, composing into one
   * [since, before) window on when the pass completed — the same rule
   * `drafts --since`/`--before` keeps on `createdAt` and `inbox` on
   * `receivedAt`. A record whose `at` does not parse as a date proves no
   * membership, so it drops out under either bound rather than guessing a
   * time — unknown stays out, never counted as recent or old. */
  since?: number;
  before?: number;
  /** Keep only passes whose free-text fields carry the needle as a
   * case-insensitive substring — the same whitespace-collapsed `--contains`
   * rule every other comms-agent read applies, matched over the pass's
   * `laneReason` and each triage summary's scrubbed `summary` line: the
   * only descriptive text a run record keeps. Structured fields are not
   * search text — `at` windows on `since`/`before`, `lane` is a routing
   * label and the triage/send counts are numbers — and a record written
   * before `summaries` existed carries none, so it can match on its
   * `laneReason` alone, never on decisions it never recorded. */
  contains?: string;
  /** Cap the returned page, newest first; `matched` still reports the true
   * filtered total. */
  limit?: number;
}

export interface CommsRunsResult {
  ok: true;
  schema: 'comms-agent.runs.v1';
  /** The true filtered total before `limit` clipped the page — verified
   * records only; `skipped` qualifies the coverage behind it. */
  matched: number;
  truncated: boolean;
  /** Damaged runs.jsonl rows the tolerant fold skipped while reading — the
   * verified count, 0 on a clean or absent journal, so a partial read never
   * passes as the complete pass history. */
  skipped: number;
  /** Newest first — the journal's own append order reversed, so `runs[0]`
   * is the same record `status.lastRun` reports. */
  runs: CommsRunSummary[];
}

const COMMS_AGENT_RUNS_ARG_KEYS: ReadonlySet<string> = new Set(['since', 'before', 'contains', 'limit']);

/** The `--contains` verdict for one run record: the pass's `laneReason`
 * and each triage summary's scrubbed `summary` line — the only free-text
 * fields a run record keeps — joined, secret-scrubbed, lowercased and
 * whitespace-collapsed like every shared `--contains` haystack, so a
 * secret-shaped value stays unfindable even though feeder-supplied text
 * sits inside agent-written summaries. `lane` is a routing label and the
 * triage/send counts are numbers, never search text; a record written
 * before `summaries` existed matches on its `laneReason` alone. */
function commsRunsContainsMatch(record: CommsRunRecord, needle: string): boolean {
  const haystack = [record.laneReason,
    ...(record.summaries ?? []).map(entry => entry.summary)].join('\n');
  return scrubSecrets(haystack).toLowerCase().replace(/\s+/g, ' ').includes(needle);
}

/** Parse `ashlr_comms_agent_runs` / `fleet_comms_agent_runs` arguments into the `commsRuns` filter — the same shared rule the drafts and inbox reads keep. */
export function parseCommsAgentRunsArgs(args: Record<string, unknown>): CommsAgentArgsParse<CommsRunsFilter> {
  if (Object.keys(args).some(key => !COMMS_AGENT_RUNS_ARG_KEYS.has(key))) {
    return { ok: false, error: 'unknown argument.' };
  }
  const contains = args.contains;
  if (contains !== undefined && (typeof contains !== 'string' || contains.trim() === '' || contains.length > COMMS_DRAFTS_CONTAINS_MAX)) {
    return { ok: false, error: 'contains must be a non-empty string.' };
  }
  const limit = args.limit;
  if (limit !== undefined && (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1 || limit > COMMS_RUNS_LIMIT_MAX)) {
    return { ok: false, error: `limit must be an integer between 1 and ${COMMS_RUNS_LIMIT_MAX}.` };
  }
  const filter: CommsRunsFilter = {};
  if (contains !== undefined) filter.contains = contains;
  if (limit !== undefined) filter.limit = limit;
  const windowError = commsAgentWindow(args, filter);
  if (windowError !== null) return { ok: false, error: windowError };
  return { ok: true, filter };
}

/**
 * The run-journal history read `status.lastRun` only ever answers the newest
 * record of: every verified pass, newest first, each projected exactly as
 * `lastRun.run` is — completion `at`, lane and `laneReason`, triage depth,
 * per-status send outcome counts and the pass's per-message `summaries`
 * (`null` on records written before the field existed). `matched` is the
 * filtered total before `limit` clips the page and `truncated` marks a
 * clipped page — the same honest-truncation pair `commsDrafts` reports, so a
 * paged read never passes a slice off as the whole pass history. An absent
 * journal is a verified-empty read and an unreadable or malformed one throws
 * like every other private store read — unknown stays an error, never an
 * empty list. `skipped` counts the damaged `runs.jsonl` rows the tolerant
 * fold could not use, so a torn row that could be a completed pass is named
 * rather than silently absent from the page.
 */
export async function commsRuns(runsDir: string, filter: CommsRunsFilter = {}): Promise<CommsRunsResult> {
  const store = await readRunHistory(runsDir);
  const hasWindow = filter.since !== undefined || filter.before !== undefined;
  const needle = commsContainsNeedle(filter.contains);
  const matched = [...store.records].reverse().filter(record => {
    if (hasWindow) {
      const at = Date.parse(record.at);
      if (!Number.isFinite(at)
          || (filter.since !== undefined && at < filter.since)
          || (filter.before !== undefined && at >= filter.before)) return false;
    }
    if (needle !== undefined && !commsRunsContainsMatch(record, needle)) return false;
    return true;
  });
  const limit = filter.limit;
  const page = limit === undefined ? matched : matched.slice(0, Math.max(0, limit));
  return {
    ok: true,
    schema: 'comms-agent.runs.v1',
    matched: matched.length,
    truncated: page.length < matched.length,
    skipped: store.skipped,
    runs: page.map(commsRunSummary),
  };
}

/** Largest page `sends --limit` returns — the same cap every comms-agent
 * read keeps. */
export const COMMS_SENDS_LIMIT_MAX = COMMS_DRAFTS_LIMIT_MAX;

/** One confirmed send as the `sends` read reports it: the send-log entry's
 * own routing fields minus `credentialHandle`. The store keeps the `phm_*`
 * secrets handle name so a later audit can name the credential, but no read
 * surface prints it — the same contract `CommsRunSend` keeps by carrying no
 * handle field — so a `phm comms-agent sends` page never emits a handle. */
export interface CommsSendRecord {
  at: string;
  transport: CommsTransport;
  recipient: string;
  result: 'sent';
}

export interface CommsSendsFilter {
  /** Narrow to one transport (`email`, `imessage`, `linkedin`, `bus`,
   * `slack`, `telegram`, `handoff`). */
  transport?: CommsTransport;
  /** Keep only sends whose recipient strictly equals this value — the same
   * exact-match rule `drafts --to` keeps, never a case-folded or substring
   * match; `--contains` is the partial-recipient read. */
  to?: string;
  /** Keep only sends whose recipient carries the needle as a
   * case-insensitive substring under the shared whitespace-collapsed
   * `--contains` rule — the only free-text field a send record keeps, since
   * the log stores routing metadata, never a body. */
  contains?: string;
  /** Keep only sends whose `at` stamp parses to at or after this epoch ms;
   * `before` is the exclusive upper bound, composing into one
   * [since, before) window on when the send completed — the same rule
   * `runs --since`/`--before` keeps on the pass's `at`. A record whose `at`
   * does not parse as a date proves no membership, so it drops out under
   * either bound rather than guessing a time — unknown stays out, never
   * counted as recent or old. */
  since?: number;
  before?: number;
  /** Cap the returned page, newest first; `matched` still reports the true
   * filtered total. */
  limit?: number;
}

export interface CommsSendsResult {
  ok: true;
  schema: 'comms-agent.sends.v1';
  /** The true filtered total before `limit` clipped the page — verified
   * records only; `skipped` qualifies the coverage behind it. */
  matched: number;
  truncated: boolean;
  /** Damaged send-log.jsonl rows the tolerant fold skipped while reading —
   * the verified count, 0 on a clean or absent log, so a partial read never
   * passes as the complete send history. */
  skipped: number;
  /** Newest first — the log's own append order reversed, so `sends[0]` is
   * the most recent confirmed send, paralleling `runs[0]`'s newest pass. */
  sends: CommsSendRecord[];
}

const COMMS_AGENT_SENDS_ARG_KEYS: ReadonlySet<string> = new Set([
  'transport', 'to', 'contains', 'since', 'before', 'limit',
]);

/** Parse `ashlr_comms_agent_sends` / `fleet_comms_agent_sends` arguments into the `commsSends` filter — the same shared rule the drafts, inbox and runs reads keep, narrowed to the fields a send record carries. */
export function parseCommsAgentSendsArgs(args: Record<string, unknown>): CommsAgentArgsParse<CommsSendsFilter> {
  if (Object.keys(args).some(key => !COMMS_AGENT_SENDS_ARG_KEYS.has(key))) {
    return { ok: false, error: 'unknown argument.' };
  }
  const transport = args.transport;
  if (transport !== undefined && (typeof transport !== 'string' || !isCommsTransport(transport))) {
    return { ok: false, error: `transport must be one of: ${COMMS_TRANSPORTS.join(', ')}.` };
  }
  const to = args.to;
  if (to !== undefined && (typeof to !== 'string' || to.trim() === '' || to.length > COMMS_DRAFTS_TO_MAX)) {
    return { ok: false, error: `to must be a non-empty recipient of at most ${COMMS_DRAFTS_TO_MAX} characters.` };
  }
  const contains = args.contains;
  if (contains !== undefined && (typeof contains !== 'string' || contains.trim() === '' || contains.length > COMMS_DRAFTS_CONTAINS_MAX)) {
    return { ok: false, error: `contains must be a non-empty needle of at most ${COMMS_DRAFTS_CONTAINS_MAX} characters.` };
  }
  const limit = args.limit;
  if (limit !== undefined && (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1 || limit > COMMS_SENDS_LIMIT_MAX)) {
    return { ok: false, error: `limit must be an integer between 1 and ${COMMS_SENDS_LIMIT_MAX}.` };
  }
  const filter: CommsSendsFilter = {};
  if (transport !== undefined) filter.transport = transport;
  if (to !== undefined) filter.to = to.trim();
  if (contains !== undefined) filter.contains = contains;
  if (limit !== undefined) filter.limit = limit;
  const windowError = commsAgentWindow(args, filter);
  if (windowError !== null) return { ok: false, error: windowError };
  return { ok: true, filter };
}

/**
 * The send-log history read `status.sendsLogged` only ever answers the count
 * of: every verified confirmed send, newest first, each projected without
 * its `credentialHandle` — the delivery audit `runs[].sends[]` cannot give,
 * since a run record keeps only per-pass outcome counts and reasons, not the
 * flat per-send ledger of what actually went out, to whom, over which
 * transport, when. `matched` is the filtered total before `limit` clips the
 * page and `truncated` marks a clipped page — the same honest-truncation
 * pair `commsRuns` reports. An absent log is a verified-empty read and an
 * unreadable or malformed one throws like every other private store read —
 * unknown stays an error, never an empty list. `skipped` counts the damaged
 * `send-log.jsonl` rows the tolerant fold could not use, so a torn row that
 * could be a confirmed send is named rather than silently absent.
 */
export async function commsSends(runsDir: string, filter: CommsSendsFilter = {}): Promise<CommsSendsResult> {
  const store = await readSendLog(runsDir);
  const to = filter.to?.trim();
  const needle = commsContainsNeedle(filter.contains);
  const hasWindow = filter.since !== undefined || filter.before !== undefined;
  const matched = [...store.entries].reverse().filter(entry => {
    if (filter.transport !== undefined && entry.transport !== filter.transport) return false;
    if (to !== undefined && to !== '' && entry.recipient !== to) return false;
    if (needle !== undefined
        && !scrubSecrets(entry.recipient).toLowerCase().replace(/\s+/g, ' ').includes(needle)) return false;
    if (hasWindow) {
      const at = Date.parse(entry.at);
      if (!Number.isFinite(at)
          || (filter.since !== undefined && at < filter.since)
          || (filter.before !== undefined && at >= filter.before)) return false;
    }
    return true;
  });
  const limit = filter.limit;
  const page = limit === undefined ? matched : matched.slice(0, Math.max(0, limit));
  return {
    ok: true,
    schema: 'comms-agent.sends.v1',
    matched: matched.length,
    truncated: page.length < matched.length,
    skipped: store.skipped,
    sends: page.map(entry => ({
      at: entry.at,
      transport: entry.transport,
      recipient: entry.recipient,
      result: entry.result,
    })),
  };
}

export function preservedIds(before: readonly InboxMessage[], kept: readonly InboxMessage[], archived: readonly InboxMessage[]): boolean {
  const after = new Set([...kept, ...archived].map(message => message.id));
  return before.length === after.size && before.every(message => after.has(message.id));
}
