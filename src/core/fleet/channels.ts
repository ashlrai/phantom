/**
 * `phm channels` — the inbound channel kinds: what is configured, where the
 * credential lives, and how much each has carried.
 *
 * `add` writes configuration only. It never accepts, stores, or prints a
 * credential: tokens and pairing secrets stay in their existing custody
 * (environment variables or private `0600` files). `status` is read-only and
 * reports real counts; a source that cannot be read reports 'unknown', never a
 * fabricated zero.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import type { AshlrConfig } from '../types.js';
import { loadConfig, saveConfig } from '../config.js';
import {
  normalizeEmailDropAddress,
  readEmailDropConfig,
  writeEmailDropConfig,
  type EmailDropConfig,
} from '../comms/email-drop-config.js';
import { commsEnabled, imessageAllowlist, probeChatDb } from '../integrations/imessage.js';
import { telegramEnabled } from '../integrations/telegram.js';
import { listTeammateTasks } from '../comms/imessage-teammate-tasks.js';
import { readTeammateResponderReceipts, TEAMMATE_RESPONDER_OPEN_REPLY_STATES } from '../comms/imessage-teammate-receipts.js';
import { readLeaderRepliesLedger, type LeaderRepliesLedgerRead } from '../comms/leader-replies-ledger.js';
import { readCommsQueue, type CommsQueueRead } from '../comms/requests.js';
import { isOwnerChannel, type OwnerChannel } from '../comms/leader-mailbox.js';
import { readOwnerUndeliveredReplies } from '../comms/owner-thread.js';
import { readPrivateFileCapped } from '../verse/preferences.js';
import { INBOUND_CHANNELS, type InboundChannel } from './channel-envelope.js';
import { replyTime } from './mason-outbox.js';
import { readInboxEntries } from './mason-inbox.js';

export type ChannelCredential = 'environment' | 'config' | 'file' | 'none-needed' | 'missing';
/** A measured count; 'unknown' when its source could not be read. */
export type CountOrUnknown = number | 'unknown';

export interface ChannelStatusRow {
  kind: InboundChannel;
  /** Config side is complete enough for the channel to carry a message. */
  configured: boolean;
  /** Where the channel's credential lives — never the value. */
  credential: ChannelCredential;
  /** Verified-sender pairing state; 'unknown' when the pairing store cannot be read; null when the channel has no pairing step. */
  paired: boolean | 'unknown' | null;
  /** Inbox entries attributed to the channel (bounded tail — same read as `phm comms inbox read`); a proven floor of the observed window while the status's `inboxTailTruncated` is set, never a complete total. */
  received: CountOrUnknown;
  /** `at` string of the newest attributed entry; null when none; 'unknown' when unreadable. */
  lastSeenAt: string | null | 'unknown';
  /** Outbound work the channel still owes: queued sends plus recorded owner-thread deliveries not yet confirmed. */
  pendingOutbound: CountOrUnknown;
  /** True when nothing stands between the channel and its next message. */
  ready: boolean;
  /** Present only when the channel's own saved config pauses it — email-drop `enabled:false` stops the whole drop pass, so the row stays `configured` but never `ready`. */
  paused?: boolean;
  /** Plain-language next step when the channel is not ready. */
  next?: string;
}

export interface ChannelsStatus {
  v: 1;
  at: string;
  /** Health of the shared inbox read every row's counts come from. */
  inbox: 'healthy' | 'missing' | 'degraded';
  /** Present (true) only when MASON-INBOX.md exceeded the bounded tail read
   * and older entries were never observed — the same `tailTruncated` signal
   * `readInboxEntries` reports. Every row's `received` is then a proven
   * floor of the observed window, not a complete count; `lastSeenAt` stays
   * exact because the tail always holds the newest entries. Absent means
   * the whole file fit the window, or the read failed — `inbox` already
   * reports that. */
  inboxTailTruncated?: true;
  channels: ChannelStatusRow[];
}

export interface ChannelsStatusOptions {
  cfg?: AshlrConfig;
  /** Defaults to ~/.ashlr-runs (honors a relocated HOME). */
  runsDir?: string;
  /** Defaults to homedir(). */
  homeDir?: string;
  /** Defaults to process.env — presence checks only, values are never read. */
  env?: NodeJS.ProcessEnv;
  now?: () => Date;
  /** A shared-inbox read the caller already made, so one pass reads the file once. */
  inbox?: Awaited<ReturnType<typeof readInboxEntries>>;
  /** A shared comms-queue read the caller already made (`readCommsQueue`), so one pass reads requests.jsonl once. */
  requests?: CommsQueueRead;
}

/**
 * One measured-or-unknown table cell, shared by the `phm channels status`
 * rollup and the `phantom.channels.v1` overview table so the spellings can
 * never disagree: null renders '-', booleans yes/no, 'unknown' and numbers
 * pass through as their own words.
 */
export function channelCell(value: string | number | boolean | null | 'unknown'): string {
  if (value === null) return '-';
  if (value === true) return 'yes';
  if (value === false) return 'no';
  return String(value);
}

/** Map an inbox `source` label back to its channel kind. */
export function channelKindForSource(source: string): InboundChannel | 'other' {
  const value = source.trim().toLowerCase();
  // Channel entries round-trip as `<slug> (<id>)` — the parenthesised id is a
  // storage artifact, so the exact-kind match runs on the bare slug. Without
  // this, `imessage (imessage-…)` matched no substring fallback and read 'other'.
  const slug = value.replace(/\s*\([^)]*\)\s*$/, '');
  if ((INBOUND_CHANNELS as readonly string[]).includes(slug)) return slug as InboundChannel;
  if (value.includes('telegram')) return 'telegram';
  if (value.includes('mail')) return 'email';
  if (value.includes('mobile') || value.includes('remote') || value.includes('phone')) return 'mobile';
  if (value.includes('page') || value.includes('7790')) return 'page';
  if (value.includes('cli') || value.includes('terminal')) return 'cli';
  if (value.includes('desktop') || value.includes('composer')) return 'desktop';
  // iMessage keeps the same compound-label fallback its siblings have: a
  // source like "Phantom iMessage" or "iMessage teammate task" slugs to
  // `phantom-imessage`/`imessage-teammate-task`, which the exact-match table
  // above cannot name — without this the entry counts as 'other' and the
  // channel's received/lastSeenAt and the overview's messages24h lose real
  // inbound traffic. 'imessage' names no other channel, so the substring
  // cannot steal another kind's entries.
  if (value.includes('imessage')) return 'imessage';
  return 'other';
}

function telegramCredential(cfg: AshlrConfig, env: NodeJS.ProcessEnv): ChannelCredential {
  if (typeof env['TELEGRAM_BOT_TOKEN'] === 'string' && env['TELEGRAM_BOT_TOKEN'].trim() !== '') return 'environment';
  if (typeof cfg.comms?.telegram?.botToken === 'string' && cfg.comms.telegram.botToken.trim() !== '') return 'config';
  return 'missing';
}

function emailCredential(homeDir: string, env: NodeJS.ProcessEnv): ChannelCredential {
  if (typeof env['PHANTOM_OPERATOR_SECRET'] === 'string' && env['PHANTOM_OPERATOR_SECRET'].trim() !== '') return 'environment';
  try {
    if (existsSync(join(homeDir, '.ashlr', 'comms', 'operator-secret'))) return 'file';
  } catch { /* unreadable stays 'missing' */ }
  return 'missing';
}

/**
 * Telegram pairing record: absent file is verified-unpaired; a present record
 * proves pairing only with a positive integer userId — anything else unreadable
 * or malformed is 'unknown', never a guessed "not paired".
 */
function telegramPaired(runsDir: string): boolean | 'unknown' {
  const path = join(runsDir, 'queue', 'telegram-pair.json');
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? false : 'unknown';
  }
  try {
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return 'unknown';
    const userId = (parsed as { userId?: unknown }).userId;
    return Number.isSafeInteger(userId) && (userId as number) > 0 ? true : 'unknown';
  } catch {
    return 'unknown';
  }
}

/**
 * Verified email senders: addresses that completed the pairing-secret handshake.
 * A missing file is a measured zero; an unreadable or malformed one is 'unknown'.
 */
export function emailPairedCount(runsDir: string): CountOrUnknown {
  const path = join(runsDir, 'queue', 'email-paired.json');
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 0 : 'unknown';
  }
  try {
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return 'unknown';
    const addresses = (parsed as { addresses?: unknown }).addresses;
    if (!Array.isArray(addresses)) return 'unknown';
    return addresses.filter((a): a is string => typeof a === 'string').length;
  } catch {
    return 'unknown';
  }
}

/** Leader-thread outbound index: 'pending' telegram deliveries. Read-only — no memo sync. */
function telegramPendingOutbound(homeDir: string): CountOrUnknown {
  const indexPath = join(homeDir, '.ashlr', 'vision', 'leader', 'thread-index.json');
  try {
    // statSync, not existsSync: a permission failure must not read as "no file".
    if (!statSync(indexPath).isFile()) return 'unknown';
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 0 : 'unknown';
  }
  try {
    const read = readPrivateFileCapped(indexPath, 512 * 1024);
    if (!read || read.truncated) return 'unknown';
    const parsed: unknown = JSON.parse(read.text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return 'unknown';
    const delivery = (parsed as { delivery?: unknown }).delivery;
    if (delivery === null || delivery === undefined) return 0;
    if (typeof delivery !== 'object' || Array.isArray(delivery)) return 'unknown';
    let pending = 0;
    for (const state of Object.values(delivery as Record<string, unknown>)) {
      if (state && typeof state === 'object' && (state as { telegram?: unknown }).telegram === 'pending') pending++;
    }
    return pending;
  } catch {
    return 'unknown';
  }
}

/**
 * `.eml` artifacts waiting in the email outbox — reply `.eml` acks and
 * `.result.eml` COS deliveries alike; the suffix-broad match counts every
 * artifact type a mail path could still pick up, never just the send
 * pass's `*.reply.eml` claim set. The directory resolves like every other
 * consumer (`phm fleet email-outbox`, the unified inbox's email-outbox
 * source, `phm comms email-cycle`): the configured `outboxDir`, else the
 * `outbox` sibling of `inboxDir` — `phm channels add email` leaves
 * `outboxDir` unset by default, so requiring it reported 'unknown' on a
 * queue those reads all measure fine. Only the top level counts: `sent/`
 * is settled, `sending/` is an in-flight claim and `drafted/` waits on the
 * approval path, not this queue. A missing outbox holds no artifacts; any
 * other read failure is 'unknown', never a guessed 0.
 */
function emailPendingOutbound(config: EmailDropConfig | undefined): CountOrUnknown {
  if (!config) return 'unknown';
  const outboxDir = config.outboxDir ?? join(config.inboxDir, '..', 'outbox');
  try {
    return readdirSync(outboxDir).filter((name) => name.endsWith('.eml')).length;
  } catch (error) {
    // A missing outbox holds no replies; any other read failure is unknown.
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 0 : 'unknown';
  }
}

/**
 * Pending comms requests still owed an outbound send — the same
 * `requests.jsonl` queue `phm comms status` reports as "pending requests"
 * and `runCommsCycle` drains through its telegram or iMessage leg. Only
 * 'pending' rows are queued outbound: a 'sent' row already reached Mason
 * and waits on a reply — inbound work, not outbound queue — while
 * answered and expired rows are settled. The count is exact only under a
 * complete queue read: a windowed tail, dropped damaged rows or an
 * unreadable store leaves a proven floor the bare number cannot express,
 * so it reports 'unknown' like every other leg; a verified-missing store
 * is a real zero.
 */
function commsRequestsPendingOutbound(queue: CommsQueueRead): CountOrUnknown {
  if (queue.status === 'unavailable') return 'unknown';
  if (queue.status === 'missing') return 0;
  if (queue.windowed === true || (queue.skipped ?? 0) > 0) return 'unknown';
  return queue.pending ?? 'unknown';
}

/**
 * The channel whose outbound leg `runCommsCycle` drains the shared comms
 * request queue on — the same transport pick the cycle makes: telegram
 * only while `telegramEnabled`; the configured telegram channel itself
 * while it is enabled but cannot send yet (the cycle's poll-only early
 * return leaves the queue owned by telegram — stalled, never rerouted to
 * iMessage); and the iMessage leg for every other config, the only
 * non-telegram send path the cycle knows.
 */
function commsRequestsChannel(cfg: AshlrConfig): 'telegram' | 'imessage' {
  if (telegramEnabled(cfg)) return 'telegram';
  if (cfg.comms?.enabled === true && cfg.comms.channel === 'telegram') return 'telegram';
  return 'imessage';
}

/** Two outbound counts into one: either leg unproven makes the whole 'unknown' — a floor passed off as the total is the dishonesty every sibling leg already refuses. */
function addOutboundCounts(a: CountOrUnknown, b: CountOrUnknown): CountOrUnknown {
  return a === 'unknown' || b === 'unknown' ? 'unknown' : a + b;
}

/**
 * Leader replies still queued for the iMessage outbound path — the
 * `<imessageStateDir>/leader-sent.jsonl` send ledger `sendLeaderReplies`
 * appends, read through `readLeaderRepliesLedger`'s last-status-per-hash
 * fold, the same read the unified inbox's `leader-replies` source serves.
 * A `failed` last row is retried on the next live pass and an outbox reply
 * no ledger row has ever claimed is attempted on one — both are queued
 * outbound work. Orphaned claims (a stale `pending` no pass retries),
 * in-flight fresh `pending` rows and resolved `sent`/`baseline` rows are
 * not queued: the first gave up, the second is mid-send, the last two are
 * done. The count is exact only under a complete ledger fold AND a
 * complete unclaimed projection — a degraded, truncated or windowed read
 * leaves a proven floor the bare count cannot express, so it reports
 * 'unknown' like every other leg; a missing ledger is a verified zero
 * (the first live pass baselines every fresh reply, so nothing is owed).
 */
async function leaderRepliesPendingOutbound(runsDir: string, now: () => Date): Promise<CountOrUnknown> {
  let read: LeaderRepliesLedgerRead;
  try {
    read = await readLeaderRepliesLedger({ runsDir, now: () => now().getTime() });
  } catch {
    return 'unknown';
  }
  if (read.state === 'missing') return 0;
  if (read.state !== 'healthy' || read.unclaimedCoverage !== 'complete') return 'unknown';
  return read.items.filter((item) => item.state === 'failed').length + read.unclaimed.length;
}

/**
 * iMessage outbound work still queued: Dot/Instinct teammate tasks reserved
 * or mid-dispatch in the `imessage.teammate-tasks.v1` ledger — the same read
 * `phm fleet imessage-tasks list` and the unified inbox's teammate-tasks
 * source serve — plus the teammate responder's own reply receipts still
 * owed a send outcome (`claimed`/`drafted`/`sending`, the same open set the
 * unified inbox's `teammate-responder` source itemizes) in
 * `<imessageStateDir>/teammate-replies.json`, plus the leader replies the
 * `leader-sent.jsonl` send ledger still owes a proven delivery
 * (`leaderRepliesPendingOutbound`). 'pending' tasks were already
 * sent and await the peer's result and 'sent'/'suppressed' replies are
 * settled bookkeeping, so neither is outbound queue; a missing store on
 * either side is a verified zero and an unreadable or invalid one is
 * 'unknown', never a guessed 0 — one leg's proven count alone would pass
 * a floor off as the whole.
 */
async function imessagePendingOutbound(runsDir: string, now: () => Date): Promise<CountOrUnknown> {
  let tasks: number;
  try {
    tasks = listTeammateTasks({ runsDir }).tasks
      .filter((task) => task.state === 'queued' || task.state === 'sending').length;
  } catch {
    return 'unknown';
  }
  const replies = readTeammateResponderReceipts({ runsDir });
  if (replies.state === 'unavailable') return 'unknown';
  const leader = await leaderRepliesPendingOutbound(runsDir, now);
  if (leader === 'unknown') return 'unknown';
  return tasks + replies.replies.filter((row) => TEAMMATE_RESPONDER_OPEN_REPLY_STATES.has(row.state)).length + leader;
}

/**
 * Owner-thread reply destinations still owed a confirmed delivery, per
 * channel: the `readOwnerUndeliveredReplies` items the unified inbox's
 * `owner-delivery` source itemizes and `phm comms status` reports as
 * `undeliveredReplies`. `failed`, `pending` and unproven attempts all count.
 * Slack destinations fold into the map but have no row here. Exact only
 * under a complete thread read AND receipts fold: an unreadable thread or a
 * truncated/damaged receipts tail can hide a 'delivered' proof, so the whole
 * leg is 'unknown'. A missing thread is a verified zero.
 */
function ownerDeliveryPendingOutbound(runsDir: string): ReadonlyMap<OwnerChannel, number> | 'unknown' {
  const read = readOwnerUndeliveredReplies({ runsDir });
  if (read.status !== 'ok') return 'unknown';
  if (read.receiptsCoverage.truncated || read.receiptsCoverage.skipped > 0) return 'unknown';
  const perChannel = new Map<OwnerChannel, number>();
  for (const item of read.items) {
    for (const destination of item.destinations) {
      perChannel.set(destination.channel, (perChannel.get(destination.channel) ?? 0) + 1);
    }
  }
  return perChannel;
}

const BUILT_IN: ReadonlySet<InboundChannel> = new Set(['cli', 'desktop', 'page']);

export async function buildChannelsStatus(opts: ChannelsStatusOptions = {}): Promise<ChannelsStatus> {
  const cfg = opts.cfg ?? loadConfig();
  const homeDir = opts.homeDir ?? homedir();
  const runsDir = opts.runsDir ?? join(homeDir, '.ashlr-runs');
  const env = opts.env ?? process.env;
  const now = opts.now ?? (() => new Date());

  const inbox = opts.inbox ?? await readInboxEntries({ runsDir, limit: Number.MAX_SAFE_INTEGER });
  const seen = new Map<InboundChannel, { received: number; lastSeenAt: string | null; lastMs: number }>();
  if (inbox.sourceState !== 'degraded') {
    for (const entry of inbox.entries) {
      const kind = channelKindForSource(entry.source);
      if (kind === 'other') continue;
      // `at` is the America/New_York wall stamp the inbox writer records —
      // replyTime reads it in Eastern time on any host zone; Date.parse
      // would shift every stamp by the host's UTC offset.
      const ms = replyTime(entry.at);
      const row = seen.get(kind) ?? { received: 0, lastSeenAt: null, lastMs: Number.NEGATIVE_INFINITY };
      row.received++;
      if (Number.isFinite(ms) && ms >= row.lastMs) { row.lastMs = ms; row.lastSeenAt = entry.at; }
      else if (row.lastSeenAt === null && !Number.isFinite(ms)) { row.lastSeenAt = entry.at; }
      seen.set(kind, row);
    }
  }

  const degraded = inbox.sourceState === 'degraded';
  const receivedOf = (kind: InboundChannel): CountOrUnknown =>
    degraded ? 'unknown' : seen.get(kind)?.received ?? 0;
  const lastSeenOf = (kind: InboundChannel): string | null | 'unknown' =>
    degraded ? 'unknown' : seen.get(kind)?.lastSeenAt ?? null;

  const telegramChatId = cfg.comms?.telegram?.chatId;
  const telegramConfigured = cfg.comms?.channel === 'telegram' && cfg.comms?.enabled === true &&
    typeof telegramChatId === 'string' && /^[1-9]\d*$/.test(telegramChatId);
  const telegramCred = telegramCredential(cfg, env);

  const emailConfig = await readEmailDropConfig(runsDir);
  const emailConfigured = emailConfig.state === 'ok';
  // `enabled:false` pauses the whole drop pass — inbound and outbound — the
  // same flag `phm comms cycle` and `phm comms email-cycle` honor, so a
  // paused channel is configured but carries nothing; reporting it ready
  // would claim a connected channel (the unified inbox annotates the same
  // pause on its pending files rather than calling the read degraded).
  const emailPaused = emailConfigured && emailConfig.config?.enabled === false;
  const emailCred = emailCredential(homeDir, env);
  const emailPairs = emailPairedCount(runsDir);

  const mobileConfigured = existsSync(join(homeDir, '.ashlr', 'verse-remote.json'));

  // The shared comms request queue is one outbound leg owned by whichever
  // channel the comms cycle's transport pick names — read once here so the
  // telegram and iMessage rows can never disagree about its depth.
  const requestsQueue = opts.requests ?? readCommsQueue();
  const requestsPending = commsRequestsPendingOutbound(requestsQueue);
  const requestsChannel = commsRequestsChannel(cfg);

  // iMessage is a first-class INBOUND_CHANNELS member: config is
  // comms.enabled + comms.imessageHandle, verified senders are the
  // imessageAllow/imessageHandle allowlist, and readiness needs chat.db
  // readable for intake — probed at the same homeDir-derived path
  // `phm imessage doctor` checks. No credential exists to custody.
  const imessageConfigured = commsEnabled(cfg);
  const imessagePaired = imessageAllowlist(cfg).length > 0;
  const chatDbState = probeChatDb(join(homeDir, 'Library', 'Messages', 'chat.db'));
  const imessageReady = imessageConfigured && chatDbState === 'ok';

  // The owner thread only fans out to owner channels; any other row kind
  // (mobile, page, cli) carries no owner outbound, a verified 0.
  const ownerPending = ownerDeliveryPendingOutbound(runsDir);
  const ownerLeg = (kind: InboundChannel): CountOrUnknown => {
    if (!isOwnerChannel(kind)) return 0;
    return ownerPending === 'unknown' ? 'unknown' : ownerPending.get(kind) ?? 0;
  };

  const rows: ChannelStatusRow[] = [
    {
      kind: 'telegram',
      configured: telegramConfigured,
      credential: telegramCred,
      paired: telegramPaired(runsDir),
      received: receivedOf('telegram'),
      lastSeenAt: lastSeenOf('telegram'),
      pendingOutbound: addOutboundCounts(
        addOutboundCounts(telegramPendingOutbound(homeDir), ownerLeg('telegram')),
        requestsChannel === 'telegram' ? requestsPending : 0),
      ready: telegramConfigured && telegramCred !== 'missing',
      ...(telegramConfigured && telegramCred !== 'missing' ? {} : {
        next: telegramConfigured
          ? 'put the bot token in TELEGRAM_BOT_TOKEN (or comms.telegram.botToken) — never on the command line'
          : 'phm channels add telegram <chat-id> — the token stays in TELEGRAM_BOT_TOKEN',
      }),
    },
    {
      kind: 'email',
      configured: emailConfigured,
      credential: emailCred,
      paired: emailPairs === 'unknown' ? 'unknown' : emailPairs > 0,
      received: receivedOf('email'),
      lastSeenAt: lastSeenOf('email'),
      pendingOutbound: addOutboundCounts(emailPendingOutbound(emailConfig.config), ownerLeg('email')),
      ready: emailConfigured && !emailPaused,
      ...(emailPaused ? { paused: true } : {}),
      ...(emailConfigured && !emailPaused ? {} : {
        next: emailPaused
          ? `the saved email-drop config sets "enabled": false — polling is paused; set "enabled": true in ${emailConfig.path} to resume`
          : emailConfig.state === 'invalid'
            ? `email-drop config is invalid at ${emailConfig.path}`
            : 'phm channels add email <inboxDir> --from <address>',
      }),
    },
    {
      kind: 'imessage',
      configured: imessageConfigured,
      credential: 'none-needed',
      paired: imessagePaired,
      received: receivedOf('imessage'),
      lastSeenAt: lastSeenOf('imessage'),
      pendingOutbound: addOutboundCounts(
        addOutboundCounts(await imessagePendingOutbound(runsDir, now), ownerLeg('imessage')),
        requestsChannel === 'imessage' ? requestsPending : 0),
      ready: imessageReady,
      ...(imessageReady ? {} : {
        next: !imessageConfigured
          ? 'run `phm imessage doctor`, then set comms.imessageHandle in ~/.ashlr/config.json'
          : chatDbState === 'blocked_full_disk_access'
            ? 'grant Full Disk Access to the app running Phantom (System Settings > Privacy & Security > Full Disk Access), then restart it'
            : process.platform === 'darwin'
              ? 'chat.db is not readable — Messages must have been used once on this Mac'
              : 'iMessage intake needs macOS',
      }),
    },
    {
      kind: 'mobile',
      configured: mobileConfigured,
      credential: 'none-needed',
      paired: null,
      received: receivedOf('mobile'),
      lastSeenAt: lastSeenOf('mobile'),
      pendingOutbound: 0,
      ready: mobileConfigured,
      ...(mobileConfigured ? {} : { next: 'the phone gateway needs ~/.ashlr/verse-remote.json — see docs/REMOTE-PHONE.md' }),
    },
    ...INBOUND_CHANNELS.filter((kind) => BUILT_IN.has(kind)).map((kind) => ({
      kind,
      configured: true,
      credential: 'none-needed' as ChannelCredential,
      paired: null,
      received: receivedOf(kind),
      lastSeenAt: lastSeenOf(kind),
      pendingOutbound: ownerLeg(kind),
      ready: true,
    })),
  ];

  // Keep the documented INBOUND_CHANNELS order.
  rows.sort((a, b) => INBOUND_CHANNELS.indexOf(a.kind) - INBOUND_CHANNELS.indexOf(b.kind));
  return {
    v: 1, at: now().toISOString(), inbox: inbox.sourceState,
    ...(inbox.tailTruncated === true ? { inboxTailTruncated: true as const } : {}),
    channels: rows,
  };
}

/**
 * The `phm channels status` human view as lines — the `inbox:` health line,
 * the per-channel rollup table and each row's `next` step — shared by the
 * `ashlr fleet channels-status` spelling so the surfaces can never disagree.
 * A floor count reads "≥n" — never a complete total passed off as fact.
 */
export function channelsStatusLines(status: ChannelsStatus): string[] {
  const lines = [
    `inbox: ${status.inbox}  (${status.inboxTailTruncated === true ? 'bounded tail truncated — received counts are floors' : 'counts from the bounded inbox tail'})`,
  ];
  const head = ['channel', 'ready', 'credential', 'paired', 'received', 'pending', 'last seen'];
  const body = status.channels.map((row) => [
    row.kind,
    channelCell(row.ready),
    row.credential,
    channelCell(row.paired),
    // A floor count reads "≥n" — never a complete total passed off as fact.
    row.received !== 'unknown' && status.inboxTailTruncated === true ? `≥${row.received}` : channelCell(row.received),
    channelCell(row.pendingOutbound),
    channelCell(row.lastSeenAt),
  ]);
  const widths = head.map((h, i) => Math.max(h.length, ...body.map((r) => r[i]!.length)));
  const line = (cols: string[]): string => cols.map((c, i) => c.padEnd(widths[i]!)).join(' ').trimEnd();
  lines.push(line(head));
  for (const cols of body) lines.push(line(cols));
  for (const row of status.channels) {
    if (row.next) lines.push(`  ${row.kind}: ${row.next}`);
  }
  return lines;
}

// ---------------------------------------------------------------------------
// add — configuration only; no transport, pairing, polling, or credential IO.
// ---------------------------------------------------------------------------

export interface ChannelAddInput {
  /** telegram: the private numeric chat id (`comms.telegram.chatId`). */
  chatId?: string;
  /** email: drop-folder inbox directory. */
  inboxDir?: string;
  /** email: verified sender allowlist (required, 1..32). */
  from?: string[];
  outboxDir?: string;
  processedDir?: string;
  cfg?: AshlrConfig;
  runsDir?: string;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
}

export interface ChannelAddResult {
  ok: boolean;
  kind: InboundChannel;
  /** Config keys written, or files written — never values. */
  changed: string[];
  credential: ChannelCredential;
  /** Absolute path written, when one file carries the whole channel config. */
  path?: string;
  /** Plain-language next step for the operator. */
  next?: string;
  reason?: string;
}

const TELEGRAM_CHAT_ID_RE = /^[1-9]\d*$/;

export async function addChannel(kind: InboundChannel, input: ChannelAddInput = {}): Promise<ChannelAddResult> {
  const env = input.env ?? process.env;
  const runsDir = input.runsDir ?? join(input.homeDir ?? homedir(), '.ashlr-runs');

  if (kind === 'telegram') {
    const chatId = input.chatId?.trim();
    if (!chatId || !TELEGRAM_CHAT_ID_RE.test(chatId)) {
      return {
        ok: false, kind, changed: [], credential: 'missing',
        reason: 'telegram needs the private numeric chat id: phm channels add telegram <chat-id> (run `phm comms setup-telegram` to discover it)',
      };
    }
    const cfg = input.cfg ?? loadConfig();
    const comms = (cfg.comms ??= {});
    const telegram = (comms.telegram ??= {});
    const changed: string[] = [];
    if (comms.enabled !== true) { comms.enabled = true; changed.push('comms.enabled'); }
    if (comms.channel !== 'telegram') { comms.channel = 'telegram'; changed.push('comms.channel'); }
    if (telegram.chatId !== chatId) { telegram.chatId = chatId; changed.push('comms.telegram.chatId'); }
    saveConfig(cfg);
    const credential = telegramCredential(cfg, env);
    return {
      ok: true, kind, changed, credential,
      next: credential === 'missing'
        ? 'put the bot token in TELEGRAM_BOT_TOKEN or comms.telegram.botToken — never on the command line; the first inbound message pairs the sender'
        : 'the first inbound message from that chat pairs the sender id',
    };
  }

  if (kind === 'email') {
    const inboxDir = input.inboxDir?.trim();
    if (!inboxDir || !isAbsolute(inboxDir)) {
      return {
        ok: false, kind, changed: [], credential: 'missing',
        reason: 'email needs an absolute drop-folder path: phm channels add email <inboxDir> --from <address>',
      };
    }
    const from: string[] = [];
    for (const raw of input.from ?? []) {
      const address = normalizeEmailDropAddress(raw);
      if (address === null) {
        return {
          ok: false, kind, changed: [], credential: 'missing',
          reason: `invalid --from address: ${raw}`,
        };
      }
      if (!from.includes(address)) from.push(address);
    }
    if (from.length < 1 || from.length > 32) {
      return {
        ok: false, kind, changed: [], credential: 'missing',
        reason: 'email needs 1..32 allowlisted From addresses: --from <address> (unlisted senders are refused)',
      };
    }
    const path = await writeEmailDropConfig(runsDir, {
      v: 1,
      inboxDir: resolve(inboxDir),
      outboxDir: input.outboxDir ? resolve(input.outboxDir) : undefined,
      processedDir: input.processedDir ? resolve(input.processedDir) : undefined,
      from,
    });
    const credential = emailCredential(input.homeDir ?? homedir(), env);
    return {
      ok: true, kind, changed: ['queue/email-drop.json'], path, credential,
      next: credential === 'missing'
        ? '`phm comms cycle` runs the drop each pass — senders stay allowlist-only until PHANTOM_OPERATOR_SECRET is set'
        : '`phm comms cycle` runs the drop each pass — the first mail carries the pairing secret on its own line',
    };
  }

  if (kind === 'mobile') {
    const configured = existsSync(join(input.homeDir ?? homedir(), '.ashlr', 'verse-remote.json'));
    return {
      ok: true, kind, changed: [], credential: 'none-needed',
      next: configured
        ? 'the phone gateway is already configured — open /verse/m'
        : 'the phone gateway needs a private ~/.ashlr/verse-remote.json — see docs/REMOTE-PHONE.md',
    };
  }

  if (kind === 'imessage') {
    // iMessage is a real INBOUND_CHANNELS member but its setup is not a
    // config write this command can complete: it needs the owner's own
    // handle in comms.imessageHandle, the macOS Full Disk Access and
    // Automation grants `phm imessage doctor` verifies, and a readable
    // chat.db. Reporting "built in" here would be a lie.
    return {
      ok: false, kind, changed: [], credential: 'none-needed',
      reason: 'iMessage setup is `phm imessage doctor` plus comms.imessageHandle in ~/.ashlr/config.json and macOS permissions — `phm channels add` cannot grant those',
    };
  }

  // cli / desktop / page are built in: posting, the composer, and the page need no config.
  return {
    ok: true, kind, changed: [], credential: 'none-needed',
    next: kind === 'cli'
      ? 'no setup — `phm comms inbox post --file <file|->` posts to the shared inbox'
      : `no setup — the ${kind} channel is built in`,
  };
}
