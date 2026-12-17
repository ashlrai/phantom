/**
 * Offline status and dry-run mapping reports for the Slack bridge
 * (RQ-AGENTNET-SLACK-1). Reads `agent-network.toml`, `comms.toml` and the local
 * observation journal only -- no socket, no Web API call, no credential read.
 * Token entries report whether a `phm_` reference NAME is configured; the
 * secret itself stays in Phantom Secrets custody and is resolved by the
 * security-reviewed poster at request time.
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { ashlrHome } from '../cloud/store.js';
import { formatAsOf } from '../comms/as-of-label.js';
import { listWorkBoard, type WorkBoardItem } from '../comms/work-board.js';
import { formatWorkItemStatusLine } from '../comms/work-item-state.js';
import { readPrivateFileCapped } from '../verse/preferences.js';
import { scrubSecrets } from '../util/scrub.js';
import {
  loadAgentNetworkConfig, loadCommsConfirmation, slackChannelForTopic, slackThreadRef, parseSlackThreadRef,
  type AgentNetworkConfig, type SlackBridgeConfig,
} from './slack-network.js';
import { readSlackJournal, type SlackJournalRead, type SlackObservation } from './slack-journal.js';
import { readSlackOutboundJournal, type SlackOutboundDeliveryStatus, type SlackOutboundPassStatus, type SlackOutboundRead } from './slack-outbound.js';
import { readSlackSendReceipts, type SlackSendReceiptRead } from './slack-send-receipts.js';
import { bindSlackReplies, type InboundRequest, type SlackReplyBinding } from './slack-reply-binding.js';
import {
  evaluateSlackAudience, slackAudienceRecipients, slackSendDecision,
  SLACK_AUDIENCE_GATES, SLACK_MEMBER_CAP,
  type SlackAudienceResult, type SlackAudienceSnapshot,
} from './slack-audience.js';

export interface SlackBridgeStatus {
  v: 1;
  at: string;
  config: { path: string; state: AgentNetworkConfig['state'] };
  slackSection: 'ok' | 'invalid' | 'absent';
  bridge: { id: string; teamId: string; ownUserId: string | null; ownBotId: string | null } | null;
  /** Phantom Secrets reference names -- never values. */
  credentials: { custody: 'phantom-secrets'; botTokenRef: string | null; appTokenRef: string | null };
  mappings: { topic: string; channel: string }[];
  teamIdentities: { slack: number; total: number };
  comms: { confirmedByMason: boolean };
  journal: {
    state: SlackJournalRead['state'];
    ingested: number;
    ignored: number;
    lastAt: string | null;
    /**
     * Ignored events bucketed by reason code: 'unspecified' when the row
     * carries none, 'invalid-reason' when the stored string is not a bounded
     * code (never echoed). Count desc, reason asc, capped rows.
     */
    ignoredReasons?: { reason: string; count: number; lastAt: string }[];
    /** Distinct reason buckets the row cap dropped from `ignoredReasons`. */
    ignoredReasonsOmitted?: number;
    /**
     * Valid stored observations the bounded projection dropped
     * (`SlackJournalRead.projectionOmitted`): `ingested`/`ignored` and every
     * `replies` count then cover only the retained newest window — floors
     * and partial verdicts, never the whole journal. Present only when true.
     */
    projectionOmitted?: boolean;
    /**
     * Damaged stored rows the bounded journal parse skipped and counted
     * (`SlackJournalRead.skipped`) — a verified count, nonzero only on a
     * 'degraded' read, where `ingested`/`ignored`, `lastAt` and every
     * `replies` count cover verified rows only. Absent on clean, 'missing'
     * and unreadable reads.
     */
    skipped?: number;
  };
  outbound: SlackOutboundStatus;
  /**
   * Ingested requests bound by exact Leader reply key to a `sent` receipt. An
   * `attempted` send is never an answer; `uncertainSends` counts attempts never
   * confirmed. `unanswered` (and the ordinary overdue notice built on it) counts
   * only requests with a known reply identity, durable bus ingress (posted or
   * duplicate) and no stored send. Bus-ingress failures are a separate class:
   * `busFailed`/`busFailedSample` hold EVERY failed row (keyed or not) and raise
   * an explicit BUS-FAILED notice, never an ordinary reply-overdue one.
   * `unverified` counts requests with no reply identity (legacy, peer path, not
   * Leader-routed), failed or not, so it OVERLAPS `busFailed` for failed
   * unidentified rows; the counters are not disjoint totals.
   * `uncertainRequests` counts keyed requests whose send is only attempted or
   * inconsistent, or whose ingress was never durably recorded. Unverified and
   * uncertain rows are neither answered nor certified unanswered.
   */
  replies: {
    state: 'ok' | 'missing' | 'degraded';
    answered: number;
    unanswered: number;
    oldestUnansweredAt: string | null;
    uncertainSends: number;
    unverified: number;
    uncertainRequests: number;
    rejected: number;
    futureDated: number;
    unansweredSample: { channelId: string; threadTs: string; messageTs: string; at: string }[];
    busFailed: number;
    busFailedSample: { channelId: string; threadTs: string; messageTs: string; at: string }[];
    /** Verified count of damaged send-store rows skipped while binding replies. */
    sendsSkipped?: number;
  };
  work: SlackWorkStatus;
  ready: boolean;
  /** Offline configuration does not establish a connected bot or receive route. */
  transport: { health: 'unknown'; observedAt: null; probeCommand: string };
  next?: string;
}

const NOTICE_PASS_FIELDS = {
  completed: 'completed',
  'dry-run': 'dryRun',
  'board-unavailable': 'boardUnavailable',
  'ledger-unavailable': 'ledgerUnavailable',
  'bindings-unavailable': 'bindingsUnavailable',
  'prev-unavailable': 'prevUnavailable',
  error: 'error',
} as const satisfies Record<SlackOutboundPassStatus, string>;

interface SlackOutboundStatus {
  state: SlackOutboundRead['state'];
  lastAt: string | null;
  /** Tallies cover retained, verified rows. An unreadable journal omits both tallies. */
  deliveries?: Record<SlackOutboundDeliveryStatus, number>;
  /** `degraded` counts the subset of completed passes with failed notices. */
  noticePasses?: Record<(typeof NOTICE_PASS_FIELDS)[SlackOutboundPassStatus] | 'degraded', number>;
  skipped?: number;
  projectionOmitted?: boolean;
}

function readSlackOutboundStatus(runsDir?: string): SlackOutboundStatus {
  const { state, entries, skipped, projectionOmitted } = readSlackOutboundJournal({ runsDir, limit: 4096 });
  // A parsed journal supplies a skipped count even when all its rows are valid.
  if (state === 'degraded' && skipped === undefined) return { state, lastAt: null };

  const deliveries = { sent: 0, duplicate: 0, uncertain: 0, refused: 0 };
  const noticePasses = {
    completed: 0, degraded: 0, dryRun: 0, boardUnavailable: 0,
    ledgerUnavailable: 0, bindingsUnavailable: 0, prevUnavailable: 0, error: 0,
  };
  for (const entry of entries) {
    if (entry.kind === 'delivery') {
      deliveries[entry.status]++;
    } else {
      noticePasses[NOTICE_PASS_FIELDS[entry.status]]++;
      if (entry.status === 'completed' && (entry.failed ?? 0) > 0) noticePasses.degraded++;
    }
  }
  return {
    state, deliveries, noticePasses,
    lastAt: entries[0] === undefined ? null : new Date(entries[0].at).toISOString(),
    ...((skipped ?? 0) > 0 ? { skipped } : {}),
    ...(projectionOmitted === true ? { projectionOmitted } : {}),
  };
}

export interface SlackBridgeStatusOptions {
  /** Explicit agent-network.toml path (tests). */
  configPath?: string;
  commsPath?: string;
  runsDir?: string;
  /** Slack transport state root holding messages.json (tests). */
  stateRoot?: string;
  home?: string;
  busRoot?: string;
  now?: () => Date;
}

/** Current receipt-backed work, shared by thread replies and the status CLI. */
export interface SlackWorkStatus {
  asOf: string | null;
  /** When asOf was read; absent means staleness cannot be proven. */
  readAt?: string;
  inbox: 'ok' | 'unavailable';
  truncated: boolean;
  items: Array<Pick<WorkBoardItem, 'id' | 'channelRef' | 'state' | 'owner' | 'claimReceipt'> & {
    pr: number | null; head: string | null; dependency: string | null;
    statusLine?: string;
  }>;
}

const safeWorkText = (text: string | null): string | null => text === null ? null
  : scrubSecrets(text).replace(/[\r\n\p{Cc}]/gu, ' ').replace(/[<>&]/g, '?').slice(0, 200);

export function readSlackWorkStatus(options: { runsDir?: string; busRoot?: string; now?: () => Date; channelRef?: string } = {}): SlackWorkStatus {
  const now = (options.now ?? (() => new Date()))();
  let asOf: string | null = null;
  try {
    const read = readPrivateFileCapped(join(options.runsDir ?? process.env.ASHLR_RUNS_DIR ?? join(homedir(), '.ashlr-runs'), 'queue/status.json'), 1024 * 1024);
    const tick: unknown = read && !read.truncated ? JSON.parse(read.text)?.last_tick : null;
    if (typeof tick === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(tick) && Number.isFinite(Date.parse(tick)) && Date.parse(tick) <= now.getTime()) asOf = new Date(tick).toISOString();
  } catch { /* Missing, malformed or future fleet time stays unknown. */ }
  const board = listWorkBoard({ root: options.busRoot ?? join(ashlrHome(), 'fleet'), now: now.getTime(), limit: 100, channelRef: options.channelRef });
  return { asOf, readAt: now.toISOString(), inbox: board.inbox, truncated: board.truncated, items: board.items
    .filter(item => item.channel === 'slack' && item.channelRef !== null && parseSlackThreadRef(item.channelRef))
    .map(item => ({ id: item.id, channelRef: item.channelRef, state: item.state,
      statusLine: formatWorkItemStatusLine({ ...item, owner: item.owner ?? undefined }).replace(/[<>&]/g, '?'),
      owner: safeWorkText(item.owner), claimReceipt: safeWorkText(item.claimReceipt),
      pr: item.result?.kind === 'verified' ? item.result.pr : null,
      head: item.result?.kind === 'verified' ? safeWorkText(item.result.head) : null,
      dependency: item.result?.kind === 'blocked' ? safeWorkText(item.result.dependency) : null })) };
}

export const SLACK_FLEET_SOURCE = 'fleet tick';

/** Fleet reading label with source; marks stale readings, never presents an unprovable one as current. */
export function slackFleetAsOf(work: SlackWorkStatus): string {
  if (work.asOf === null) return 'fleet as of unknown';
  const readAt = work.readAt === undefined ? null : new Date(work.readAt);
  if (readAt === null || Number.isNaN(readAt.getTime())) return `fleet as of unknown from ${SLACK_FLEET_SOURCE}`;
  return `fleet ${formatAsOf(SLACK_FLEET_SOURCE, work.asOf, readAt)}`;
}

/** Match the exact receipt, never a different request sharing the thread. */
export function slackWorkStatusLine(work: SlackWorkStatus, body: Record<string, unknown>): string {
  const aliases = [body.inReplyTo, body.in_reply_to, body.requestId];
  const supplied = aliases.map(value => typeof value === 'string' && value.length > 0 ? value : null);
  const matches = work.items.filter(row => supplied.some((value, index) => value !== null &&
    (index === 2 ? createHash('sha256').update(JSON.stringify(['slack', row.id])).digest('hex') : row.id) === value));
  const candidate = matches.length === 1 ? matches[0] : undefined;
  const item = candidate && supplied.every((value, index) => value === null || value === (index === 2
    ? createHash('sha256').update(JSON.stringify(['slack', candidate.id])).digest('hex') : candidate.id)) ? candidate : undefined;
  const detail = item?.state === 'VERIFIED' ? `PR ${item.pr ?? 'unknown'}; head ${item.head ?? 'unknown'}`
    : item?.state === 'BLOCKED' ? `dependency ${item.dependency ?? 'unknown'}`
      : `owner ${item?.owner ?? 'unknown'}; claim ${item?.claimReceipt ?? 'unknown'}`;
  return item?.statusLine ? `${item.statusLine} · ${scrubSecrets(detail).replace(/[\r\n\p{Cc}\p{Zl}\p{Zp}]/gu, ' ').replace(/[<>&]/g, '?')}`
    : `${item?.state ?? 'UNKNOWN'}; ${detail}; ${slackFleetAsOf(work)}`;
}

function slackIdentityCount(config: AgentNetworkConfig): number {
  return config.teamIdentities.filter((identity) => identity.channel === 'slack').length;
}

function nextStep(state: AgentNetworkConfig['state'], slack: AgentNetworkConfig['slack'], bridge: SlackBridgeConfig | undefined, slackIds: number, ingested: number, ignored: number, topReason: string | undefined, journalIncomplete: boolean): string {
  if (state === 'missing') return 'create ~/.ashlr/agent-network.toml -- see docs/AGENT-NETWORK.md (Slack bridge)';
  if (state === 'invalid') return 'fix ~/.ashlr/agent-network.toml -- the file does not parse as TOML';
  if (slack === 'invalid') return 'fix the [slack] table -- strict parse fails closed; see docs/AGENT-NETWORK.md (Slack bridge)';
  if (bridge === undefined) return 'add a [slack] table with team_id and at least one [[slack.map]] entry';
  if (bridge.botTokenRef === undefined || bridge.appTokenRef === undefined) {
    return 'name phm_ secret references for the bot and app tokens -- the Slack app and its scopes are Mason\'s step';
  }
  if (bridge.map.length === 0) return 'add at least one [[slack.map]] { topic, channel } binding';
  if (slackIds === 0) return 'add [team] identities entries with channel = "slack" for the allowlisted members and agents';
  // An omitted projection tail or a degraded parse (damaged rows skipped,
  // torn tail) can hide ingested rows, so "every observed event was ignored"
  // is only claimed over a complete verified window.
  if (ingested === 0 && ignored > 0 && !journalIncomplete) {
    return `ready, but every observed event was ignored (top reason: ${topReason ?? 'unspecified'}); fix that before expecting replies`;
  }
  return 'mapping is ready; run phm channels slack probe --json for authenticated identity, then phm channels slack run --seconds 60 --json';
}

/**
 * Reason codes are static, bounded strings -- the only shape the status
 * surface repeats back. Anything else recorded in the journal is reported as
 * 'invalid-reason' so a malformed line can never echo raw text here.
 */
const IGNORED_REASON_CODE = /^[a-z0-9][a-z0-9_.:-]{0,63}$/;
const IGNORED_REASONS_MAX_ROWS = 8;

/**
 * Ingested journal rows that carry the ids a reply can bind to, in journal
 * order. Rows without channel/message/thread ids are skipped: they cannot be
 * bound, so callers must treat them as unanswered rather than answered.
 */
export function slackInboundRequests(entries: readonly SlackObservation[]): InboundRequest[] {
  const requests: InboundRequest[] = [];
  for (const entry of entries) {
    if (entry.decision === 'ingested' && entry.channelId && entry.messageTs && entry.threadTs) {
      requests.push({ at: entry.at, channelId: entry.channelId, messageTs: entry.messageTs, threadTs: entry.threadTs,
        ...(entry.requestId !== undefined ? { requestId: entry.requestId } : {}) });
    }
  }
  return requests;
}

interface SlackReplyEvidence {
  journal: SlackJournalRead;
  sends: SlackSendReceiptRead;
  binding: SlackReplyBinding;
  failed: SlackReplyBinding;
  /** Request ids whose journal row proves durable bus ingress (posted or duplicate). */
  durable: ReadonlySet<string>;
  /** Keyed requests with durable ingress and no stored send, oldest first. */
  unansweredByAge: InboundRequest[];
  /** Every bus-failed row (keyed or not), oldest first. */
  failedRows: InboundRequest[];
}

/**
 * The journal + send-store + reply-binding pipeline `buildSlackBridgeStatus`
 * and `readSlackOverdueRows` share: one bounded journal read, one send-store
 * read, both reply bindings and the durable-ingress filter, so the status
 * counters and the overdue notice can never disagree about the evidence.
 */
function readSlackReplyEvidence(options: { runsDir?: string; stateRoot?: string; now: () => Date }): SlackReplyEvidence {
  const journal = readSlackJournal({ ...(options.runsDir ? { runsDir: options.runsDir } : {}), limit: 4096 });
  const requests = slackInboundRequests(journal.entries.filter((entry) => entry.bus !== 'failed'));
  const failedRequests = slackInboundRequests(journal.entries.filter((entry) => entry.bus === 'failed'));
  const sends = readSlackSendReceipts(options.stateRoot ? { stateRoot: options.stateRoot } : {});
  const binding = bindSlackReplies({ requests, receipts: sends.receipts, now: options.now() });
  // Failed bus appends never reached durable ingress and cannot consume sent
  // evidence: they are reported as their own class, keyed or not.
  const failed = bindSlackReplies({ requests: failedRequests, receipts: [], now: options.now() });
  const failedRows = [...failed.unanswered, ...failed.unverified, ...failed.uncertain]
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  // Ordinary overdue needs a positively known Leader reply identity AND durable
  // ingress. A keyed row whose ingress was never recorded is uncertain, not overdue.
  const durable = new Set(journal.entries
    .filter((e) => e.decision === 'ingested' && (e.bus === 'posted' || e.bus === 'duplicate') && e.requestId !== undefined)
    .map((e) => e.requestId!));
  const unansweredByAge = binding.unanswered.filter((r) => r.requestId !== undefined && durable.has(r.requestId))
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  return { journal, sends, binding, failed, durable, unansweredByAge, failedRows };
}

export function buildSlackBridgeStatus(options: SlackBridgeStatusOptions = {}): SlackBridgeStatus {
  const now = options.now ?? (() => new Date());
  const config = loadAgentNetworkConfig({ ...(options.configPath ? { path: options.configPath } : {}), ...(options.home ? { home: options.home } : {}) });
  const bridge = config.slack !== undefined && config.slack !== 'invalid' ? config.slack : undefined;
  const { journal, sends, binding, failed, durable, unansweredByAge, failedRows } = readSlackReplyEvidence({
    ...(options.runsDir ? { runsDir: options.runsDir } : {}),
    ...(options.stateRoot ? { stateRoot: options.stateRoot } : {}),
    now,
  });
  let ingested = 0;
  let ignored = 0;
  const reasonRows = new Map<string, { count: number; lastAt: string }>();
  for (const entry of journal.entries) {
    if (entry.decision === 'ingested') {
      ingested++;
    } else {
      ignored++;
      const reason = entry.reason === undefined ? 'unspecified' : IGNORED_REASON_CODE.test(entry.reason) ? entry.reason : 'invalid-reason';
      const row = reasonRows.get(reason);
      if (row === undefined) reasonRows.set(reason, { count: 1, lastAt: entry.at });
      else {
        row.count++;
        if (entry.at > row.lastAt) row.lastAt = entry.at;
      }
    }
  }
  const sortedReasons = [...reasonRows.entries()]
    .map(([reason, row]) => ({ reason, count: row.count, lastAt: row.lastAt }))
    .sort((a, b) => b.count - a.count || (a.reason < b.reason ? -1 : a.reason > b.reason ? 1 : 0));
  const ignoredReasons = sortedReasons.slice(0, IGNORED_REASONS_MAX_ROWS);
  const unknownIngress = binding.unanswered.length - unansweredByAge.length;
  // 'answered' also needs durable ingress; an exact key with unknown ingress is uncertain.
  const answeredDurable = binding.answered.filter((r) => r.requestId !== undefined && durable.has(r.requestId)).length;
  const answeredUnknownIngress = binding.answered.length - answeredDurable;
  const unverified = binding.unverified.length + failed.unverified.length;
  const uncertain = binding.uncertain.length + unknownIngress + answeredUnknownIngress;
  const confirmedByMason = loadCommsConfirmation({ ...(options.commsPath ? { path: options.commsPath } : {}), ...(options.home ? { home: options.home } : {}) });
  const slackIds = slackIdentityCount(config);
  const ready = config.state === 'ok' && bridge !== undefined &&
    bridge.botTokenRef !== undefined && bridge.appTokenRef !== undefined &&
    bridge.map.length > 0 && slackIds > 0;
  return {
    v: 1,
    at: now().toISOString(),
    config: { path: config.path, state: config.state },
    slackSection: config.slack === 'invalid' ? 'invalid' : config.slack === undefined ? 'absent' : 'ok',
    bridge: bridge === undefined ? null : {
      id: bridge.bridgeId, teamId: bridge.teamId,
      ownUserId: bridge.ownUserId ?? null, ownBotId: bridge.ownBotId ?? null,
    },
    credentials: {
      custody: 'phantom-secrets',
      botTokenRef: bridge?.botTokenRef ?? null,
      appTokenRef: bridge?.appTokenRef ?? null,
    },
    mappings: bridge?.map.map((entry) => ({ topic: entry.topic, channel: entry.channel })) ?? [],
    teamIdentities: { slack: slackIds, total: config.teamIdentities.length },
    comms: { confirmedByMason },
    journal: {
      state: journal.state, ingested, ignored,
      lastAt: journal.entries[0]?.at ?? null,
      ignoredReasons,
      ignoredReasonsOmitted: sortedReasons.length - ignoredReasons.length,
      ...(journal.projectionOmitted === true ? { projectionOmitted: true } : {}),
      ...((journal.skipped ?? 0) > 0 ? { skipped: journal.skipped } : {}),
    },
    outbound: readSlackOutboundStatus(options.runsDir),
    replies: {
      state: journal.state === 'degraded' || sends.state === 'degraded' ? 'degraded'
        : journal.state === 'missing' && sends.state === 'missing' ? 'missing' : 'ok',
      answered: answeredDurable,
      unanswered: unansweredByAge.length,
      oldestUnansweredAt: unansweredByAge[0]?.at ?? null,
      uncertainSends: sends.receipts.filter((r) => r.state === 'attempted').length,
      unverified, uncertainRequests: uncertain,
      rejected: binding.rejected + failed.rejected,
      futureDated: binding.futureDated + failed.futureDated,
      unansweredSample: unansweredByAge.slice(0, 5).map((r) => ({
        channelId: r.channelId, threadTs: r.threadTs, messageTs: r.messageTs, at: r.at,
      })),
      busFailed: failedRows.length,
      busFailedSample: failedRows.slice(0, 5).map((r) => ({
        channelId: r.channelId, threadTs: r.threadTs, messageTs: r.messageTs, at: r.at,
      })),
      ...(sends.skipped !== undefined ? { sendsSkipped: sends.skipped } : {}),
    },
    work: readSlackWorkStatus(options),
    ready,
    transport: { health: 'unknown', observedAt: null, probeCommand: 'phm channels slack probe --json' },
    next: nextStep(config.state, config.slack, bridge, slackIds, ingested, ignored, ignoredReasons[0]?.reason,
      journal.state !== 'ok' || journal.projectionOmitted === true),
  };
}

/**
 * The full overdue candidate set behind the Slack reply-overdue owner notice:
 * every durably-ingressed keyed request with no stored send and every
 * bus-failed journal row, each oldest first. `buildSlackBridgeStatus` exposes
 * only five-row display samples (`unansweredSample`/`busFailedSample`); a
 * backlog past them would otherwise never reach the notice, because the
 * samples always name the same oldest rows. `state` and `projectionOmitted`
 * carry the same fail-closed gates the status's `replies.state` and
 * `journal.projectionOmitted` give the notice: anything but 'ok', or an
 * omitted projection tail, means the lists are floors — callers must not act
 * on them. Offline only: no socket, no Web API call, no credential read.
 */
export interface SlackOverdueRead {
  /** Same verdict `replies.state` carries in the bridge status. */
  state: 'ok' | 'missing' | 'degraded';
  /** True when the bounded journal projection dropped valid older rows. */
  projectionOmitted: boolean;
  unanswered: InboundRequest[];
  busFailed: InboundRequest[];
}

export function readSlackOverdueRows(options: { runsDir?: string; stateRoot?: string; now?: () => Date } = {}): SlackOverdueRead {
  const evidence = readSlackReplyEvidence({
    ...(options.runsDir ? { runsDir: options.runsDir } : {}),
    ...(options.stateRoot ? { stateRoot: options.stateRoot } : {}),
    now: options.now ?? (() => new Date()),
  });
  return {
    state: evidence.journal.state === 'degraded' || evidence.sends.state === 'degraded' ? 'degraded'
      : evidence.journal.state === 'missing' && evidence.sends.state === 'missing' ? 'missing' : 'ok',
    projectionOmitted: evidence.journal.projectionOmitted === true,
    unanswered: evidence.unansweredByAge,
    busFailed: evidence.failedRows,
  };
}

// ---------------------------------------------------------------------------
// map -- dry-run of the mapping tables and the outbound gate chain
// ---------------------------------------------------------------------------

export interface SlackMapReport {
  v: 1;
  dryRun: true;
  at: string;
  config: { path: string; state: AgentNetworkConfig['state'] };
  bridge: { id: string; teamId: string } | null;
  mappings: { topic: string; channel: string; threadRefExample: string }[];
  /** Present with --topic: where a bus message to that topic would be planned. */
  route?: { topic: string; ok: boolean; channel?: string; reason?: 'unmapped-topic' };
  /** Gates the poster runs before any send, in order. */
  audienceGates: readonly string[];
  /** Present with --snapshot: the evaluated audience and the send-policy verdict. */
  audience?: SlackAudienceResult;
  sendPolicy?: { status: 'sent' | 'drafted' | 'refused'; reason: string };
  comms: { confirmedByMason: boolean };
  memberCap: number;
  note: string;
}

const MAP_NOTE = 'dry run only -- no socket, no Slack API call, no post; authenticated probe/run commands verify the actual execution lane separately';

export function buildSlackMapReport(options: SlackBridgeStatusOptions & {
  topic?: string;
  snapshot?: SlackAudienceSnapshot;
  snapshotChannel?: string;
} = {}): SlackMapReport {
  const now = options.now ?? (() => new Date());
  const config = loadAgentNetworkConfig({ ...(options.configPath ? { path: options.configPath } : {}), ...(options.home ? { home: options.home } : {}) });
  const bridge = config.slack !== undefined && config.slack !== 'invalid' ? config.slack : undefined;
  const confirmedByMason = loadCommsConfirmation({ ...(options.commsPath ? { path: options.commsPath } : {}), ...(options.home ? { home: options.home } : {}) });
  const report: SlackMapReport = {
    v: 1,
    dryRun: true,
    at: now().toISOString(),
    config: { path: config.path, state: config.state },
    bridge: bridge === undefined ? null : { id: bridge.bridgeId, teamId: bridge.teamId },
    mappings: (bridge?.map ?? []).map((entry) => ({
      topic: entry.topic,
      channel: entry.channel,
      threadRefExample: slackThreadRef(bridge!.teamId, entry.channel, '<root_ts>'),
    })),
    audienceGates: SLACK_AUDIENCE_GATES,
    comms: { confirmedByMason },
    memberCap: SLACK_MEMBER_CAP,
    note: MAP_NOTE,
  };
  if (options.topic !== undefined) {
    const channel = bridge === undefined ? undefined : slackChannelForTopic(bridge, options.topic);
    report.route = channel === undefined
      ? { topic: options.topic, ok: false, reason: 'unmapped-topic' }
      : { topic: options.topic, ok: true, channel };
  }
  if (options.snapshot !== undefined && bridge !== undefined) {
    const channelId = options.snapshotChannel ?? (options.topic !== undefined ? slackChannelForTopic(bridge, options.topic) : undefined);
    if (channelId !== undefined) {
      const audience = evaluateSlackAudience(bridge, config.teamIdentities, channelId, options.snapshot);
      report.audience = audience;
      if (audience.status === 'postable') {
        report.sendPolicy = slackSendDecision({
          recipients: slackAudienceRecipients(bridge, options.snapshot),
          teamIdentities: config.teamIdentities,
          external: audience.external,
          confirmedByMason,
        });
      } else {
        report.sendPolicy = { status: 'refused', reason: 'audience evaluation did not prove a team-only channel' };
      }
    }
  }
  return report;
}

// ---------------------------------------------------------------------------
// Human views and the --snapshot file read shared by every CLI spelling
// (`phm channels slack status|map` and `ashlr fleet slack status|map`) so the
// surfaces can never disagree on a line.
// ---------------------------------------------------------------------------

function slackStatusCell(value: string | number | boolean | null): string {
  if (value === null) return '-';
  if (value === true) return 'yes';
  if (value === false) return 'no';
  return String(value);
}

/** The `slack status` human read: one line per report section, work items indented. */
export function slackBridgeStatusLines(status: SlackBridgeStatus): string[] {
  const lines: string[] = [];
  lines.push(`config: ${status.config.state} (${status.config.path})`);
  lines.push(`slack section: ${status.slackSection}`);
  if (status.bridge !== null) {
    lines.push(`bridge: ${status.bridge.id}  team: ${status.bridge.teamId}`);
    lines.push(`self ids: user=${slackStatusCell(status.bridge.ownUserId)} bot=${slackStatusCell(status.bridge.ownBotId)}`);
  }
  lines.push(`credentials: phantom-secrets refs bot=${slackStatusCell(status.credentials.botTokenRef)} app=${slackStatusCell(status.credentials.appTokenRef)}`);
  lines.push(`mappings: ${status.mappings.length === 0 ? '(none)' : ''}`);
  for (const entry of status.mappings) lines.push(`  ${entry.topic} -> ${entry.channel}`);
  lines.push(`team identities: slack=${status.teamIdentities.slack} total=${status.teamIdentities.total}`);
  lines.push(`comms confirmedByMason: ${slackStatusCell(status.comms.confirmedByMason)}`);
  lines.push(`journal: ${status.journal.state} ingested=${status.journal.ingested} ignored=${status.journal.ignored} last=${slackStatusCell(status.journal.lastAt)}` +
    `${status.journal.projectionOmitted === true ? ' projectionOmitted=true (counts cover the retained window only)' : ''}` +
    `${status.journal.skipped !== undefined ? ` skipped=${status.journal.skipped} (damaged rows skipped)` : ''}`);
  const ignoredReasons = status.journal.ignoredReasons ?? [];
  lines.push(`ignored reasons: ${ignoredReasons.length === 0 ? 'none' : ignoredReasons.map((row) => `${row.reason}=${row.count}`).join(', ')}`);
  const { outbound } = status;
  const outboundSummary = `outbound: ${outbound.state} last=${slackStatusCell(outbound.lastAt)}`;
  if (outbound.deliveries && outbound.noticePasses) {
    const { sent, duplicate, uncertain, refused } = outbound.deliveries;
    const { completed, degraded, dryRun, boardUnavailable, ledgerUnavailable, bindingsUnavailable, prevUnavailable, error } = outbound.noticePasses;
    lines.push(`${outboundSummary} sent=${sent} duplicate=${duplicate} uncertain=${uncertain} refused=${refused}` +
      `${outbound.projectionOmitted ? ' projectionOmitted=true (counts cover the retained window only)' : ''}` +
      `${outbound.skipped !== undefined ? ` skipped=${outbound.skipped} (damaged rows skipped)` : ''}`);
    lines.push(`notice passes: completed=${completed} degraded=${degraded} dryRun=${dryRun} boardUnavailable=${boardUnavailable} ledgerUnavailable=${ledgerUnavailable} bindingsUnavailable=${bindingsUnavailable} prevUnavailable=${prevUnavailable} error=${error}`);
  } else {
    lines.push(`${outboundSummary} (counts unknown)`);
  }
  const r = status.replies;
  lines.push(`replies: ${r.state} answered=${r.answered} unanswered=${r.unanswered} oldest=${slackStatusCell(r.oldestUnansweredAt)} uncertain=${r.uncertainSends} unverified=${r.unverified} uncertainRequests=${r.uncertainRequests} busFailed=${r.busFailed}` +
    `${r.sendsSkipped !== undefined ? ` sendsSkipped=${r.sendsSkipped} (counts cover verified receipts only)` : ''}`);
  lines.push(`work: ${status.work.inbox}; ${slackFleetAsOf(status.work)}${status.work.truncated ? '; latest only' : ''}`);
  for (const item of status.work.items) lines.push(`  ${item.id}: ${slackWorkStatusLine(status.work, { inReplyTo: item.id })}`);
  lines.push(`ready: ${slackStatusCell(status.ready)}`);
  // Configuration readiness is not transport evidence: only an authenticated
  // probe/run observes health, so status reports the honest unknown triple.
  lines.push(`transport: health=${status.transport.health} observedAt=${status.transport.observedAt ?? 'unknown'} probe=${status.transport.probeCommand}`);
  if (status.next) lines.push(`next: ${status.next}`);
  return lines;
}

/** The `slack map` human read: config/bridge head, the mapping table, then the evaluated verdicts. */
export function slackMapReportLines(report: SlackMapReport): string[] {
  const lines: string[] = [];
  lines.push(`config: ${report.config.state} (${report.config.path})`);
  if (report.bridge !== null) lines.push(`bridge: ${report.bridge.id}  team: ${report.bridge.teamId}`);
  lines.push('mappings:');
  for (const entry of report.mappings) lines.push(`  ${entry.topic} <-> ${entry.channel}   thread: ${entry.threadRefExample}`);
  if (report.mappings.length === 0) lines.push('  (none)');
  if (report.route !== undefined) {
    lines.push(report.route.ok
      ? `route: ${report.route.topic} -> ${report.route.channel}`
      : `route: ${report.route.topic} -> refused (${report.route.reason ?? 'unmapped-topic'})`);
  }
  if (report.audience !== undefined) {
    const audience = report.audience;
    lines.push(`audience: ${audience.status}${audience.reason ? ` (${audience.reason})` : ''} members=${audience.memberCount}`);
    if (audience.refusedMembers !== undefined) lines.push(`  refused members: ${audience.refusedMembers.join(', ')}`);
  }
  if (report.sendPolicy !== undefined) lines.push(`send policy: ${report.sendPolicy.status} (${report.sendPolicy.reason})`);
  lines.push(`comms confirmedByMason: ${slackStatusCell(report.comms.confirmedByMason)}`);
  lines.push(report.note);
  return lines;
}

/** Same bound the `--snapshot` file read has always applied. */
export const SLACK_AUDIENCE_SNAPSHOT_MAX_BYTES = 1024 * 1024;

/**
 * The `slack map --snapshot <file>` read: a private `{conversation, members}`
 * JSON object — `conversation` a non-array object, `members` an array of
 * non-array objects — capped at {@link SLACK_AUDIENCE_SNAPSHOT_MAX_BYTES}.
 * Anything else (missing, unreadable, truncated, malformed JSON, wrong
 * shape) answers `null`; the caller prints its own refusal naming the path.
 */
export function readSlackAudienceSnapshotFile(path: string): SlackAudienceSnapshot | null {
  const read = readPrivateFileCapped(path, SLACK_AUDIENCE_SNAPSHOT_MAX_BYTES);
  if (read === null || read.truncated) return null;
  try {
    const parsed: unknown = JSON.parse(read.text);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
    const conversation = (parsed as Record<string, unknown>)['conversation'];
    const members = (parsed as Record<string, unknown>)['members'];
    if (typeof conversation !== 'object' || conversation === null || Array.isArray(conversation)) return null;
    if (!Array.isArray(members) || members.some((member) => typeof member !== 'object' || member === null || Array.isArray(member))) return null;
    return { conversation: conversation as SlackAudienceSnapshot['conversation'], members: members as SlackAudienceSnapshot['members'] };
  } catch {
    return null;
  }
}
