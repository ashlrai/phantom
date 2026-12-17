/**
 * Canonical owner thread. Every allowed inbound message lands in one ordered
 * record with its channel, sender and timestamp. Leader replies fan out to
 * the channel the owner used and to the desktop thread. Idempotency keys
 * make retries one message and one send per destination.
 *
 * iMessage bodies stay in this private file. Their bus mirror is redacted.
 * KILL and the comms pause halt every adapter before a transport is called.
 */
import { plainAge } from '../fleet/agent-conversation-model.js';
import { teammateReplyGapFromInbox, type TeammateReplyGap } from './teammate-reply-gap.js';
import { readReceiptsDetailed, recordDelivery, type DeliveryReceiptCoverage, type MessageReceipts } from '../leader/delivery-receipts.js';
import { createHash, randomUUID } from 'node:crypto';
import { linkSync, lstatSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { checkSendPolicy } from '../agents/channel-policy.js';
import { appendBusInbox } from '../fleet/bus-inbox.js';
import { CHANNEL_BUS_TTL_MS } from '../fleet/channel-bus-publish.js';
import { INBOX_MAX_CHARS } from '../fleet/mason-inbox.js';
import { acquireLocalStoreLockWithOutcome, releaseLocalStoreLock } from '../fleet/local-store-lock.js';
import type { BusChannel, BusEnvelope } from '../fleet/bus-envelope.js';
import { isPaused } from './pause.js';
import { killSwitchOn } from '../sandbox/policy.js';
import { scrubSecrets } from '../util/scrub.js';
import { readStableRegularFile } from '../util/stable-file-read.js';
import { fsyncDirectory } from '../util/durability.js';
import { writePrivateFileAtomically } from '../util/private-file-write.js';
import { ensurePrivateDirectory } from '../verse/preferences.js';
import {
  OWNER_THREAD_CLAIM_KEY,
  OWNER_THREAD_ID,
  createLeaderMailbox,
  OWNER_CHANNELS,
  isOwnerChannel,
  ownerChannelToBus,
  type LeaderMailbox,
  type OwnerChannel,
} from './leader-mailbox.js';
import {
  adapterStatus,
  busIdentity,
  fanoutChannels,
  listAdapterStatus,
  ownerAllowed,
  type OwnerAdapterStatus,
  type OwnerChannelTransport,
  type OwnerInbound,
  type OwnerThreadSettings,
} from './owner-channel.js';
import { ownerThreadViewPredicate, type OwnerThreadReadFilter } from './owner-thread-view.js';
import { readOwnerReplyLedger } from './owner-reply-ledger.js';
import {
  findArchivedOwnerInbound,
  latestArchivedOwnerInbound,
  scanOwnerThreadArchives,
  type OwnerThreadArchiveCoverage,
  type OwnerThreadArchiveScan,
} from './owner-thread-archive.js';

export { ownerThreadViewPredicate };
export type { OwnerThreadReadFilter };

const MAX_MESSAGES = 2_000;
const MAX_BYTES = 1_048_576;
const KEY = /^[A-Za-z0-9._:-]{8,80}$/;
/** Bound on bus mirrors owed by live messages; oldest pendings drop first. */
const PENDING_MIRROR_MAX = 500;

export interface OwnerThreadMessage {
  seq: number;
  id: string;
  idempotencyKey: string;
  channel: OwnerChannel;
  senderId: string;
  direction: 'inbound' | 'outbound';
  at: string;
  text: string;
  replyTo?: string;
  fanout?: OwnerChannel[];
  channelRef?: string;
  /** Local notices may contain private excerpts, even on the desktop channel. */
  localNotice?: true;
}

interface ThreadState {
  v: 1;
  threadId: typeof OWNER_THREAD_ID;
  messages: OwnerThreadMessage[];
  deliveries: Record<string, 'sent'>;
  base?: number;
  archivedKeys?: string[];
  /** Idempotency keys of live messages whose bus mirror has not been confirmed posted; retried on each write. */
  pendingMirror?: string[];
}

export interface OwnerThreadOptions {
  runsDir: string;
  capacity?: { messages: number; bytes: number };
  busRoot?: string;
  now?: () => number;
  settings: OwnerThreadSettings;
  transports?: Partial<Record<OwnerChannel, OwnerChannelTransport>>;
  mailbox?: LeaderMailbox;
  halted?: boolean;
  paused?: boolean;
}

export interface OwnerInboundInput {
  channel: OwnerChannel;
  senderId: string;
  text: string;
  idempotencyKey: string;
  at: number;
  channelRef?: string;
}

export interface OwnerReplyInput {
  text: string;
  replyTo?: string;
  idempotencyKey?: string;
}

export interface OwnerThreadResult {
  status: 'accepted' | 'duplicate' | 'refused' | 'halted' | 'unavailable' | 'partial' | 'sent';
  reason?: string;
  seq?: number;
  idempotencyKey?: string;
  deliveries?: Array<{ channel: OwnerChannel; status: 'sent' | 'duplicate' | 'refused' | 'disabled' | 'halted'; reason: string }>;
}

export interface OwnerCommsStatus {
  schema: 'comms.owner-thread.status.v1';
  claimKey: typeof OWNER_THREAD_CLAIM_KEY;
  threadId: typeof OWNER_THREAD_ID;
  kill: boolean;
  paused: boolean;
  /** Live plus archived-base message count; null when the thread is unreadable — unknown stays unknown, never 0. */
  messages: number | null;
  adapters: OwnerAdapterStatus[];
  /** Additive: how long teammate texts have waited for a reply (metadata only). */
  replyGap: TeammateReplyGap[];
  /** Additive: inbound messages no recorded outbound reply cites, counted
   * over the live window plus every archive the bounded scan could read —
   * `archivesCoverage` says how much of the archive set that count could
   * prove, so `skipped > 0` (or a null coverage) makes it a floor, never a
   * fabricated total; null when the thread itself is unreadable. */
  awaitingReply: number | null;
  /** Additive: recorded replies with at least one fanout destination not confirmed delivered; null when the thread is unreadable. */
  undeliveredReplies: number | null;
  /** Additive: live messages whose bus mirror still owes a post; null when the thread is unreadable. */
  pendingMirrors: number | null;
  /** Additive: coverage of the bounded delivery-receipts tail read behind
   * `undeliveredReplies` — `truncated`/`skipped` mean a reply's 'delivered'
   * receipt may sit beyond the window or inside a damaged row, so the count
   * rests on partial evidence; null when the thread is unreadable. */
  receiptsCoverage: DeliveryReceiptCoverage | null;
  /** Additive: coverage of the archived-window scan behind `awaitingReply` —
   * `archives` discovered archive files, `skipped` the ones the scan could
   * not use; `skipped > 0` means an unanswered inbound or a reply citation
   * may sit in an archive the read never saw, so `awaitingReply` is a floor
   * over readable archives. Null when the thread is unreadable or the
   * archive scan itself failed — `awaitingReply` then covers the live
   * window only and the archived side stays unknown. */
  archivesCoverage: OwnerThreadArchiveCoverage | null;
  /** Additive: PLAN-LOG reply sends the owner-reply ledger still records
   * 'pending' — `<runsDir>/leader/owner-reply.json`, the per-entry send
   * state `phm owner reply` and the owner-live tick's plan-reply leg write
   * under the `plan-<16 hex>` reply ids. The send marks 'pending' before
   * `transport.deliver` and only a 'refused' verdict deletes the key, so a
   * crash or thrown deliver between the two writes leaves 'pending'
   * forever and every later pass answers 'Previous send is unconfirmed;
   * not sending twice.' — this count names that stuck-send debt the
   * unified inbox's `owner-reply` source itemizes as
   * `owner-reply-unconfirmed`. Read through the same
   * `readOwnerReplyLedger` leaf the inbox serves, under the same runs
   * dir, in its own try so an unreadable ledger degrades only this count
   * and never the thread's: 'missing' (a verified-absent file — no send
   * was ever recorded) is a real 0, 'unavailable' or a throwing read
   * stays null — unknown, never an invented empty ledger. The ledger
   * keeps no timestamps and no reply text, so the count is the
   * pending-id total alone. */
  pendingPlanReplies: number | null;
}

function clock(options: OwnerThreadOptions): number {
  const value = (options.now ?? Date.now)();
  if (!Number.isSafeInteger(value) || value < 0) throw new Error('Invalid owner-thread clock');
  return value;
}

function safeRef(value: string | undefined): boolean {
  return value === undefined || (value.length > 0 && value.length <= 256 && Array.from(value).every(character => {
    const code = character.charCodeAt(0);
    return code > 31 && code !== 127;
  }));
}

function cleanText(text: string): string | null {
  if (typeof text !== 'string') return null;
  const value = text.replace(/\r\n?/g, '\n').trim();
  if (!value || value.length > INBOX_MAX_CHARS || scrubSecrets(value) !== value) return null;
  return value;
}

/** A captured `false` does not hide a KILL or pause that appears later. */
function halted(options: OwnerThreadOptions): boolean {
  return options.halted === true || killSwitchOn();
}

function paused(options: OwnerThreadOptions): boolean {
  return options.paused === true || isPaused();
}

function threadDir(options: { runsDir: string }): string {
  return join(options.runsDir, 'leader');
}

function blank(): ThreadState {
  return { v: 1, threadId: OWNER_THREAD_ID, messages: [], deliveries: {} };
}

function validMessage(value: OwnerThreadMessage, seq: number): boolean {
  return value.seq === seq && KEY.test(value.idempotencyKey) && isOwnerChannel(value.channel) &&
    (value.direction === 'inbound' || value.direction === 'outbound') &&
    typeof value.at === 'string' && typeof value.text === 'string' && typeof value.senderId === 'string' &&
    (value.localNotice === undefined || (value.localNotice === true && value.channel === 'desktop' && value.direction === 'outbound'));
}

function readState(options: { runsDir: string }): ThreadState {
  const file = join(threadDir(options), 'owner-thread.json');
  try { lstatSync(file); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return blank();
    throw new Error('Owner thread unavailable');
  }
  const result = readStableRegularFile(file, { anchorPath: threadDir(options), maxFileBytes: MAX_BYTES, remainingBytes: MAX_BYTES });
  if (!result.ok) throw new Error('Owner thread unavailable');
  const parsed = JSON.parse(result.text) as ThreadState;
  if (parsed.v !== 1 || parsed.threadId !== OWNER_THREAD_ID || !Array.isArray(parsed.messages) ||
      !parsed.deliveries || typeof parsed.deliveries !== 'object' || Array.isArray(parsed.deliveries)) {
    throw new Error('Owner thread unavailable');
  }
  const base = parsed.base ?? 0;
  if (!Number.isSafeInteger(base) || base < 0 || !Number.isSafeInteger(base + parsed.messages.length) ||
      (parsed.archivedKeys !== undefined && (!Array.isArray(parsed.archivedKeys) || parsed.archivedKeys.length > 5000 ||
        parsed.archivedKeys.some(key => typeof key !== 'string' || !/^[a-f0-9]{16}$/.test(key)))) ||
      (parsed.pendingMirror !== undefined && (!Array.isArray(parsed.pendingMirror) || parsed.pendingMirror.length > PENDING_MIRROR_MAX ||
        parsed.pendingMirror.some(key => typeof key !== 'string' || !KEY.test(key))))) {
    throw new Error('Owner thread unavailable');
  }
  parsed.messages.forEach((message, index) => {
    if (!validMessage(message, base + index + 1)) throw new Error('Owner thread unavailable');
  });
  return parsed;
}

function capacity(options: OwnerThreadOptions): { messages: number; bytes: number } {
  const value = options.capacity;
  if (!value) return { messages: MAX_MESSAGES, bytes: MAX_BYTES };
  if (!Number.isSafeInteger(value.messages) || value.messages < 2 || value.messages > MAX_MESSAGES ||
      !Number.isSafeInteger(value.bytes) || value.bytes < 2 || value.bytes > MAX_BYTES) throw new Error('Invalid owner thread capacity');
  return value;
}

function keyDigest(key: string): string {
  return createHash('sha256').update(key).digest('hex').slice(0, 16);
}

function rotate(options: OwnerThreadOptions, state: ThreadState): void {
  const cap = capacity(options);
  const size = () => Buffer.byteLength(JSON.stringify(state));
  if (state.messages.length <= cap.messages && size() <= cap.bytes) return;
  const archived: OwnerThreadMessage[] = [];
  while (state.messages.length > Math.floor(cap.messages / 2) || size() > Math.floor(cap.bytes / 2)) {
    const message = state.messages.shift();
    if (!message) throw new Error('Owner thread full');
    archived.push(message);
    state.base = (state.base ?? 0) + 1;
    state.archivedKeys = [...(state.archivedKeys ?? []), keyDigest(message.idempotencyKey)].slice(-5000);
    if (message.direction === 'outbound') {
      for (const key of Object.keys(state.deliveries)) {
        if (key.slice(0, key.lastIndexOf(':')) === message.idempotencyKey) delete state.deliveries[key];
      }
    }
  }
  const directory = threadDir(options);
  const target = join(directory, `owner-thread-archive-${archived[0]!.seq}-${archived[archived.length - 1]!.seq}.json`);
  const text = JSON.stringify({ v: 1, threadId: OWNER_THREAD_ID, messages: archived });
  try {
    lstatSync(target);
    const existing = readStableRegularFile(target, { anchorPath: directory, maxFileBytes: MAX_BYTES * 2, remainingBytes: MAX_BYTES * 2 });
    if (!existing.ok || existing.text !== text) throw new Error('Owner thread archive conflict');
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const staged = join(directory, `.${randomUUID()}.archive`);
  writePrivateFileAtomically(join(directory, `.${randomUUID()}.tmp`), staged, text, {
    anchorPath: directory, label: 'Owner thread archive',
  });
  try { linkSync(staged, target); fsyncDirectory(directory); } finally { unlinkSync(staged); }
}

function writeState(options: OwnerThreadOptions, state: ThreadState): void {
  const directory = threadDir(options);
  const text = JSON.stringify(state);
  const cap = capacity(options);
  if (state.messages.length > cap.messages || Buffer.byteLength(text) > cap.bytes) throw new Error('Owner thread full');
  writePrivateFileAtomically(join(directory, `.${randomUUID()}.tmp`), join(directory, 'owner-thread.json'), text, {
    anchorPath: directory, label: 'Owner thread',
  });
}

async function transaction<T>(options: OwnerThreadOptions, work: (state: ThreadState) => Promise<T>): Promise<T> {
  const directory = threadDir(options);
  ensurePrivateDirectory(options.runsDir);
  ensurePrivateDirectory(directory);
  const acquired = acquireLocalStoreLockWithOutcome(join(directory, 'owner-thread.lock'), 0, { anchorPath: directory });
  if (acquired.state !== 'acquired') throw new Error('Owner thread busy');
  try {
    const state = readState(options);
    const result = await work(state);
    flushPendingMirrors(options, state);
    rotate(options, state);
    writeState(options, state);
    return result;
  } finally {
    releaseLocalStoreLock(acquired.lock);
  }
}

function envelope(id: string, channel: BusChannel, direction: 'inbound' | 'outbound', text: string | null): BusEnvelope {
  return {
    id, from: direction === 'inbound' ? 'mason' : 'leader', to: direction === 'inbound' ? 'leader' : 'mason',
    priority: 'P0', ttl: CHANNEL_BUS_TTL_MS,
    body: text === null
      ? { kind: 'owner-thread', threadId: OWNER_THREAD_ID, channel, redacted: true }
      : { kind: 'owner-thread', threadId: OWNER_THREAD_ID, channel, text },
    channel, channel_ref: OWNER_THREAD_ID,
    sender: { agent_id: direction === 'inbound' ? 'mason' : 'leader', vendor: 'phantom', human: direction === 'inbound', team: true },
    external: false, origin_bridge: 'owner-thread',
  };
}

/**
 * Mirror one recorded message onto the bus. The mirror is fleet visibility,
 * never the record: a store that cannot take the post must not veto the
 * thread write — rolling back a recorded send mark would make the retry
 * deliver to the owner a second time on channels whose transports carry no
 * idempotency. A transient post failure keeps the message's idempotency key
 * in `pendingMirror` so the next thread write retries it; `posted` and
 * `duplicate` clear the debt. `invalid` and `conflict` can never post, so
 * the key drops rather than retrying forever.
 */
function mirror(options: OwnerThreadOptions, state: ThreadState, message: OwnerThreadMessage): void {
  const busChannel = ownerChannelToBus(message.channel);
  const text = message.channel === 'imessage' || message.localNotice === true ? null : message.text;
  const post = appendBusInbox(envelope(`ot-${message.idempotencyKey}`, busChannel, message.direction, text), {
    root: options.busRoot, now: options.now,
  });
  if (post.status === 'posted' || post.status === 'duplicate') {
    if (state.pendingMirror !== undefined) {
      const kept = state.pendingMirror.filter(key => key !== message.idempotencyKey);
      if (kept.length === 0) delete state.pendingMirror;
      else state.pendingMirror = kept;
    }
    return;
  }
  if (post.status === 'invalid' || post.status === 'conflict') return;
  if (state.pendingMirror?.includes(message.idempotencyKey)) return;
  state.pendingMirror = [...(state.pendingMirror ?? []), message.idempotencyKey].slice(-PENDING_MIRROR_MAX);
}

/**
 * Retry bus mirrors a previous write could not post. Runs inside the thread
 * transaction before rotation, so a message still live gets its mirror ahead
 * of archival; a key whose message already rotated out is dropped — the
 * archive keeps the record and the bus TTL would likely have lapsed anyway.
 */
function flushPendingMirrors(options: OwnerThreadOptions, state: ThreadState): void {
  const pending = state.pendingMirror;
  if (pending === undefined || pending.length === 0) return;
  const live = new Set(state.messages.map(message => message.idempotencyKey));
  const kept = pending.filter(key => live.has(key));
  if (kept.length === 0) delete state.pendingMirror;
  else state.pendingMirror = kept;
  for (const key of [...(state.pendingMirror ?? [])]) {
    const message = state.messages.find(row => row.idempotencyKey === key);
    if (message) mirror(options, state, message);
  }
}

function appendMessage(state: ThreadState, message: Omit<OwnerThreadMessage, 'seq' | 'id'>): OwnerThreadMessage {
  const seq = (state.base ?? 0) + state.messages.length + 1;
  if (!Number.isSafeInteger(seq)) throw new Error('Owner thread full');
  const stored: OwnerThreadMessage = { ...message, seq, id: `m${seq}` };
  state.messages.push(stored);
  return stored;
}

function mailboxFor(options: OwnerThreadOptions): LeaderMailbox {
  return options.mailbox ?? createLeaderMailbox({ runsDir: options.runsDir, busRoot: options.busRoot, now: options.now });
}

export async function acceptOwnerInbound(input: OwnerInboundInput, options: OwnerThreadOptions): Promise<OwnerThreadResult> {
  if (halted(options) || paused(options)) return { status: 'halted', reason: 'Adapters are halted.' };
  const text = cleanText(input.text);
  if (!isOwnerChannel(input.channel) || !KEY.test(input.idempotencyKey) || !text || !safeRef(input.channelRef)) {
    return { status: 'refused', reason: 'Owner message is invalid.' };
  }
  const gate = adapterStatus(input.channel, options.settings, false, false);
  if (!gate.configured || !ownerAllowed(input.channel, input.senderId, options.settings)) {
    return { status: 'refused', reason: 'Sender is not the configured owner for that channel.' };
  }
  if (!Number.isSafeInteger(input.at) || input.at < 0) return { status: 'refused', reason: 'Owner message is invalid.' };
  try {
    return await transaction(options, async state => {
      if (state.archivedKeys?.includes(keyDigest(input.idempotencyKey))) return { status: 'duplicate' as const, idempotencyKey: input.idempotencyKey };
      const existing = state.messages.find(message => message.idempotencyKey === input.idempotencyKey);
      if (existing) return { status: 'duplicate' as const, seq: existing.seq, idempotencyKey: existing.idempotencyKey };
      const receipt = await mailboxFor(options).accept({
        channel: input.channel, senderId: input.senderId, text, idempotencyKey: input.idempotencyKey, receivedAt: input.at,
      });
      if (receipt.status !== 'accepted' && receipt.status !== 'duplicate') {
        return { status: receipt.status === 'unavailable' ? 'unavailable' as const : 'refused' as const, reason: receipt.reason };
      }
      const stored = appendMessage(state, {
        idempotencyKey: input.idempotencyKey, channel: input.channel, senderId: input.senderId,
        direction: 'inbound', at: new Date(input.at).toISOString(), text,
        ...(input.channelRef ? { channelRef: input.channelRef } : {}),
      });
      mirror(options, state, stored);
      return { status: 'accepted' as const, seq: stored.seq, idempotencyKey: stored.idempotencyKey };
    });
  } catch (error) {
    return { status: 'unavailable', reason: error instanceof Error ? error.message : 'Owner thread is unavailable.' };
  }
}

function replyKey(input: OwnerReplyInput, replyTo: string, text: string): string {
  if (input.idempotencyKey) return input.idempotencyKey;
  const digest = createHash('sha256').update(JSON.stringify([replyTo, text])).digest('hex').slice(0, 16);
  return `reply-${digest}`;
}

export async function sendOwnerReply(input: OwnerReplyInput, options: OwnerThreadOptions): Promise<OwnerThreadResult> {
  if (halted(options) || paused(options)) return { status: 'halted', reason: 'Adapters are halted.' };
  const text = cleanText(input.text);
  if (!text) return { status: 'refused', reason: 'Reply text is not sendable.' };
  if (input.idempotencyKey !== undefined && !KEY.test(input.idempotencyKey)) {
    return { status: 'refused', reason: 'Reply identity is invalid.' };
  }
  try {
    return await transaction(options, async state => {
      if (input.idempotencyKey && state.archivedKeys?.includes(keyDigest(input.idempotencyKey))) {
        return { status: 'duplicate' as const, idempotencyKey: input.idempotencyKey };
      }
      let inbound = input.replyTo
        ? state.messages.find(message => message.direction === 'inbound' && message.idempotencyKey === input.replyTo)
        : [...state.messages].reverse().find(message => message.direction === 'inbound');
      if (!inbound) {
        // Rotation preserves every message but moves it out of the live
        // window; the reply target still resolves through the archives so
        // an unanswered inbound that aged past the cap stays answerable and
        // its awaiting mark can clear. Archives are write-once, so the
        // lookup inside the thread lock cannot race a rotation.
        const lookup = input.replyTo
          ? findArchivedOwnerInbound(options, input.replyTo)
          : latestArchivedOwnerInbound(options);
        if (lookup.message) inbound = lookup.message;
        else if (!lookup.exhaustive) {
          return { status: 'unavailable' as const, reason: 'Owner thread archives are incomplete.' };
        }
      }
      if (!inbound) return { status: 'refused' as const, reason: 'No owner message to answer.' };
      if (!ownerAllowed(inbound.channel, inbound.senderId, options.settings)) {
        return { status: 'refused' as const, reason: 'Sender is not the configured owner for that channel.' };
      }
      const key = replyKey(input, inbound.idempotencyKey, text);
      if (!KEY.test(key)) return { status: 'refused' as const, reason: 'Reply identity is invalid.' };
      if (state.archivedKeys?.includes(keyDigest(key))) return { status: 'duplicate' as const, idempotencyKey: key };
      const prior = state.messages.find(message => message.direction === 'outbound' && message.idempotencyKey === key);
      if (prior && prior.text !== text) return { status: 'refused' as const, reason: 'A different reply already owns this identity.' };
      if (prior && prior.replyTo !== inbound.idempotencyKey) return { status: 'refused' as const, reason: 'This reply identity belongs to a different owner request.' };
      const destinations = fanoutChannels(inbound.channel);
      const deliveries: NonNullable<OwnerThreadResult['deliveries']> = [];
      for (const channel of destinations) {
        const receiptKey = `${key}:${channel}`;
        if (state.deliveries[receiptKey] === 'sent') {
          deliveries.push({ channel, status: 'duplicate', reason: 'Already delivered to the owner.' });
          continue;
        }
        const ownerId = options.settings.owners[channel];
        const gate = adapterStatus(channel, options.settings, false, false);
        if (!gate.configured || !ownerId) {
          deliveries.push({ channel, status: 'disabled', reason: gate.reason });
          continue;
        }
        const policy = checkSendPolicy({
          channel: ownerChannelToBus(channel),
          recipients: [ownerId],
          teamIdentities: options.settings.team,
          external: false,
          confirmedByMason: options.settings.confirmed,
        });
        if (policy.status !== 'sent') {
          deliveries.push({ channel, status: 'refused', reason: 'Replies only go to the confirmed owner.' });
          continue;
        }
        if (!options.settings.team.some(identity => identity.channel === busIdentity(channel, ownerId).channel && identity.id === ownerId)) {
          deliveries.push({ channel, status: 'refused', reason: 'Replies only go to the confirmed owner.' });
          continue;
        }
        const transport = options.transports?.[channel];
        if (!transport) {
          deliveries.push({ channel, status: 'disabled', reason: 'No transport is attached for this channel.' });
          continue;
        }
        const kill = halted(options);
        const hold = paused(options);
        const liveGate = adapterStatus(channel, options.settings, kill, hold);
        if (kill || hold || !liveGate.enabled) {
          deliveries.push({ channel, status: kill || hold ? 'halted' : 'disabled', reason: liveGate.reason });
          continue;
        }
        let result: { status: 'sent' | 'duplicate' | 'refused' };
        try {
          result = await transport.deliver({
            idempotencyKey: receiptKey, text, ownerId,
            ...(channel === inbound.channel && inbound.channelRef ? { channelRef: inbound.channelRef } : {}),
          });
        }
        catch { result = { status: 'refused' }; }
        if (result.status === 'sent' || result.status === 'duplicate') {
          state.deliveries[receiptKey] = 'sent';
          deliveries.push({ channel, status: result.status, reason: 'Delivered to the owner.' });
        } else {
          deliveries.push({ channel, status: 'refused', reason: 'Channel transport refused the owner reply.' });
        }
      }
      let messageId = prior?.id;
      if (!prior) {
        const stored = appendMessage(state, {
          idempotencyKey: key, channel: inbound.channel, senderId: 'leader', direction: 'outbound',
          at: new Date(clock(options)).toISOString(), text, replyTo: inbound.idempotencyKey, fanout: destinations,
        });
        mirror(options, state, stored);
        messageId = stored.id;
      }
      if (messageId) {
        for (const row of deliveries) {
          const ok = row.status === 'sent' || row.status === 'duplicate';
          recordDelivery(options.runsDir, messageId, row.channel, ok ? 'delivered' : 'failed', ok ? undefined : row.reason);
        }
      }
      const sent = deliveries.some(row => row.status === 'sent' || row.status === 'duplicate');
      const complete = deliveries.every(row => row.status === 'sent' || row.status === 'duplicate');
      if (complete && deliveries.every(row => row.status === 'duplicate')) {
        return { status: 'duplicate' as const, idempotencyKey: key, deliveries };
      }
      return { status: complete ? 'sent' as const : sent ? 'partial' as const : 'refused' as const, idempotencyKey: key, deliveries };
    });
  } catch {
    return { status: 'unavailable', reason: 'Owner thread is unavailable.' };
  }
}

/**
 * Record a proactive Leader post (brief, recap, ping) as one outbound desktop
 * line so the owner thread shows what was sent elsewhere. Calls no transport:
 * nothing leaves the machine. Same halt, secret and idempotency rules as replies.
 */
export async function postOwnerNotice(input: { text: string; idempotencyKey: string }, options: OwnerThreadOptions): Promise<OwnerThreadResult> {
  if (halted(options) || paused(options)) return { status: 'halted', reason: 'Adapters are halted.' };
  const text = cleanText(input.text);
  if (!text || typeof input.idempotencyKey !== 'string' || !KEY.test(input.idempotencyKey)) {
    return { status: 'refused', reason: 'Notice is not recordable.' };
  }
  const key = input.idempotencyKey;
  try {
    return await transaction(options, async state => {
      const prior = state.messages.find(message => message.idempotencyKey === key);
      if (prior) return { status: 'duplicate' as const, seq: prior.seq, idempotencyKey: key };
      if (state.archivedKeys?.includes(keyDigest(key))) return { status: 'duplicate' as const, idempotencyKey: key };
      const stored = appendMessage(state, {
        idempotencyKey: key, channel: 'desktop', senderId: 'leader', direction: 'outbound',
        at: new Date(clock(options)).toISOString(), text, fanout: ['desktop'],
      });
      mirror(options, state, stored);
      return { status: 'accepted' as const, seq: stored.seq, idempotencyKey: key };
    });
  } catch {
    return { status: 'unavailable', reason: 'Owner thread is unavailable.' };
  }
}

export const OWNER_HELLO_TEXT ='Leader is live here, reply to talk to me.';

export interface OwnerHelloResult {
  status: 'sent' | 'partial' | 'refused' | 'duplicate' | 'halted' | 'unavailable';
  deliveries: Array<{ channel: OwnerChannel; status: 'sent' | 'duplicate' | 'refused' | 'disabled' | 'halted'; reason: string }>;
}

/**
 * Tell the owner, once per enabled channel, that the channel is live. Same gate
 * as `sendOwnerReply`: only the confirmed owner, never while halted or paused.
 * A recorded receipt makes later calls a no-op for the same verified binding.
 * Legacy channel-only receipts do not establish which owner received them.
 */
export async function sendOwnerHello(options: OwnerThreadOptions): Promise<OwnerHelloResult> {
  if (halted(options) || paused(options)) return { status: 'halted', deliveries: [] };
  try {
    return await transaction(options, async state => {
      const deliveries: OwnerHelloResult['deliveries'] = [];
      for (const channel of OWNER_CHANNELS) {
        if (channel === 'desktop') continue;
        const ownerId = options.settings.owners[channel];
        const gate = adapterStatus(channel, options.settings, false, false);
        if (!gate.enabled || !ownerId) {
          deliveries.push({ channel, status: 'disabled', reason: gate.reason });
          continue;
        }
        const transport = options.transports?.[channel];
        if (!transport) {
          deliveries.push({ channel, status: 'disabled', reason: 'No transport is attached for this channel.' });
          continue;
        }
        const policy = checkSendPolicy({
          channel: ownerChannelToBus(channel), recipients: [ownerId], teamIdentities: options.settings.team,
          external: false, confirmedByMason: options.settings.confirmed,
        });
        if (policy.status !== 'sent') {
          deliveries.push({ channel, status: 'refused', reason: 'Hello only goes to the confirmed owner.' });
          continue;
        }
        const kill = halted(options);
        const hold = paused(options);
        if (kill || hold) {
          deliveries.push({ channel, status: 'halted', reason: 'Adapters are halted.' });
          continue;
        }
        const digest = createHash('sha256').update(JSON.stringify([channel, ownerId])).digest('hex');
        const key = `hello-${channel}-v2-${digest.slice(0, 40)}`;
        const receiptKey = `${key}:${channel}`;
        if (state.deliveries[receiptKey] === 'sent' || state.archivedKeys?.includes(keyDigest(key))) {
          deliveries.push({ channel, status: 'duplicate', reason: 'Hello already sent.' });
          continue;
        }
        let result: { status: 'sent' | 'duplicate' | 'refused' };
        try { result = await transport.deliver({ idempotencyKey: receiptKey, text: OWNER_HELLO_TEXT, ownerId }); }
        catch { result = { status: 'refused' }; }
        if (result.status !== 'sent' && result.status !== 'duplicate') {
          deliveries.push({ channel, status: 'refused', reason: 'Channel transport refused the hello.' });
          continue;
        }
        state.deliveries[receiptKey] = 'sent';
        const stored = appendMessage(state, {
          idempotencyKey: key, channel, senderId: 'leader', direction: 'outbound',
          at: new Date(clock(options)).toISOString(), text: OWNER_HELLO_TEXT, fanout: [channel],
        });
        mirror(options, state, stored);
        deliveries.push({ channel, status: result.status, reason: 'Delivered to the owner.' });
      }
      // Disabled channels are skipped, not failures. Only a refusal makes the run partial.
      const sent = deliveries.some(row => row.status === 'sent');
      const failed = deliveries.some(row => row.status === 'refused' || row.status === 'halted');
      const status: OwnerHelloResult['status'] = sent
        ? (failed ? 'partial' : 'sent')
        : !failed && deliveries.some(row => row.status === 'duplicate') ? 'duplicate' : 'refused';
      return { status, deliveries };
    });
  } catch {
    return { status: 'unavailable', deliveries: [] };
  }
}

/** Per-channel delivery receipts keyed by outbound message id; a channel with no record is unknown. */
export type OwnerThreadReceipts = Record<string, MessageReceipts>;

const OWNER_LIVE_NOTICE_KEY_PREFIX = 'leader-live-';

/**
 * The generated "Leader is live here" notice identity, `leader-live-<owner
 * channel>`, minted by `planOwnerLiveNotices` in owner-live-notice.ts. Matched
 * on the stored key only, never the text: a human reply that repeats the
 * notice wording stays an ordinary reply. Persisted notices carry the same
 * key, so historical threads classify without migration.
 */
export function isOwnerLiveNoticeKey(key: string): boolean {
  return key.startsWith(OWNER_LIVE_NOTICE_KEY_PREFIX) && isOwnerChannel(key.slice(OWNER_LIVE_NOTICE_KEY_PREFIX.length));
}

/**
 * Outbound messages that answer an inbound via `replyTo`, excluding the live
 * notice. A notice cites the inbound it greets so its fanout and receipts
 * resolve, but it never answers the owner's request. Both the awaiting-reply
 * and undelivered-reply projections read this set.
 */
function recordedReplies(state: ThreadState): OwnerThreadMessage[] {
  return state.messages.filter(message =>
    message.direction === 'outbound' && typeof message.replyTo === 'string' && !isOwnerLiveNoticeKey(message.idempotencyKey));
}

/**
 * Live inbound messages no recorded reply cites. `sendOwnerReply` stores the
 * answered inbound's idempotency key in `replyTo`; a reply recorded but
 * undelivered still counts as answered — channel delivery stays with the
 * receipts. A proactive notice never clears the mark. Archived inbound
 * messages are outside the live window this read covers; the whole-thread
 * awaiting mark `readOwnerAwaitingReplies` and `readOwnerCommsStatus`
 * report folds them in through `archivedAwaitingMessages`.
 */
function awaitingReplyMessages(state: ThreadState): OwnerThreadMessage[] {
  const answered = replyCitationKeys(state.messages);
  return state.messages
    .filter(message => message.direction === 'inbound' && !answered.has(message.idempotencyKey));
}

/**
 * The `replyTo` citations one message set carries — the same rule
 * `recordedReplies` applies to the live window: a recorded reply cites the
 * inbound it answers, and a live notice never counts.
 */
function replyCitationKeys(messages: readonly OwnerThreadMessage[]): Set<string> {
  const cited = new Set<string>();
  for (const message of messages) {
    if (message.direction === 'outbound' && typeof message.replyTo === 'string' && !isOwnerLiveNoticeKey(message.idempotencyKey)) {
      cited.add(message.replyTo);
    }
  }
  return cited;
}

/**
 * Archived inbound messages no recorded outbound reply cites — the
 * archive-window half of the awaiting-reply mark. Citations fold from both
 * windows: an archived reply can only cite an archived inbound (its target
 * always predates it), while a live reply recorded after rotation can still
 * cite an inbound that has since rotated out. `coverage.skipped > 0` means
 * an archive the scan could not use may hold either side of that fold, so
 * the result is a floor over readable archives.
 */
function archivedAwaitingMessages(state: ThreadState, scan: OwnerThreadArchiveScan): OwnerThreadMessage[] {
  const answered = replyCitationKeys([...scan.messages, ...state.messages]);
  return scan.messages.filter(message => message.direction === 'inbound' && !answered.has(message.idempotencyKey));
}

function awaitingReplyIds(state: ThreadState): string[] {
  return awaitingReplyMessages(state).map(message => message.id);
}

/** Longest `--contains` needle the thread read accepts; the message text it matches is already bounded far shorter. */
export const OWNER_THREAD_CONTAINS_MAX = 512;

/** The idempotency-key grammar every stored message key — and every `replyTo` citation of one — satisfies. */
export function isOwnerThreadKey(value: string): boolean {
  return KEY.test(value);
}

/**
 * The ordered owner thread, capped to the newest `limit` messages that pass
 * `filter` (receipt joins and the awaiting-reply mark follow the same slice,
 * so a filtered view never shows marks for rows it hid). `direction` keeps
 * only what the owner sent or only what we answered; the awaiting-reply mark
 * only ever applies to inbound rows, so an outbound slice reports none.
 * `contains` keeps
 * only messages whose stored text carries the needle as a case-insensitive
 * substring with whitespace collapsed on both sides — intake already refuses
 * secret-shaped text, so the match runs over the same scrubbed content the
 * row prints. `replyTo` keeps only the exchange rooted at one message key —
 * the message carrying that `idempotencyKey` plus every reply citing it —
 * across every channel the reply fanned out to. `awaiting` keeps only the
 * live inbound messages the awaiting-reply mark names — the same set
 * `awaitingReply` reports, sliced into the view itself. `undelivered` keeps
 * only the live outbound replies the `undeliveredReplies` mark names — the
 * same set `readOwnerUndeliveredReplies` reports, sliced into the view
 * itself. `mirrorPending` keeps only the live messages whose bus-mirror
 * post is still owed — the same set `readOwnerMirrorPending` itemizes and
 * the `mirrorPending` mark reports, sliced into the view itself.
 * `matched` reports the filtered total before the `limit` cap and
 * `omitted` the matched messages the cap left out — `matched` minus the
 * shown page, the same honest-truncation pair `--matched` on the bus reads
 * and `matched`/`omitted` on the work feed apply — so a capped page never
 * passes a truncated slice off as the whole view. An unreadable thread
 * still
 * reports `unavailable` with
 * `awaitingReply: null`, `undeliveredReplies: null`, `mirrorPending: null`,
 * `matched: null` and
 * `omitted: null` —
 * unknown stays
 * unknown, never an empty filtered
 * list passed off as fact.
 */
export function readOwnerThread(options: OwnerThreadOptions, limit = 200, filter?: OwnerThreadReadFilter):
  | { schema: 'comms.owner-thread.v1'; threadId: typeof OWNER_THREAD_ID; messages: OwnerThreadMessage[]; receipts: OwnerThreadReceipts; awaitingReply: string[]; undeliveredReplies: string[]; mirrorPending: string[]; matched: number; omitted: number;
      /** Coverage of the bounded delivery-receipts tail the `receipts` join
       * and `undeliveredReplies` mark were folded from — `truncated`/`skipped`
       * mean a 'delivered' receipt may sit beyond the window or inside a
       * damaged row, so those fields rest on partial evidence. */
      receiptsCoverage: DeliveryReceiptCoverage }
  | { schema: 'comms.owner-thread.v1'; threadId: typeof OWNER_THREAD_ID; messages: []; receipts: OwnerThreadReceipts; awaitingReply: null; undeliveredReplies: null; mirrorPending: null; unavailable: true; matched: null; omitted: null; receiptsCoverage: null } {
  const cap = Number.isSafeInteger(limit) && limit > 0 ? Math.min(limit, 200) : 200;
  const inView = ownerThreadViewPredicate(filter);
  try {
    const state = readState(options);
    const awaiting = filter?.awaiting === true
      ? new Set(awaitingReplyMessages(state).map(message => message.id))
      : undefined;
    // The undelivered mark is a standing read field like awaitingReply, so
    // the reply scan runs on every view — the same bounded receipt join
    // readOwnerCommsStatus pays — never only when the slice asks for it.
    const undeliveredRead = undeliveredReplyItems(state, options.runsDir);
    const undelivered = new Set(undeliveredRead.items.map(item => item.id));
    // The mirror-pending mark is a standing read field like awaitingReply:
    // `state.pendingMirror` already lists the owed idempotency keys, so the
    // live messages they resolve to cost no extra store read — a key whose
    // message rotated to the archives simply matches no live row here, the
    // same `message: null` residue `readOwnerMirrorPending` reports.
    const mirrorPendingKeys = new Set(state.pendingMirror ?? []);
    const mirrorPendingMessages = state.messages.filter(message => mirrorPendingKeys.has(message.idempotencyKey));
    const mirrorPending = filter?.mirrorPending === true
      ? new Set(mirrorPendingMessages.map(message => message.id))
      : undefined;
    // Marks follow the same effective slice as the messages — the shared
    // predicate plus whichever live-window slices are set — so a filtered
    // view never reports marks for rows it hid: an outbound-only
    // `undelivered` slice reports no awaiting inbound, an inbound-only
    // `awaiting` slice reports no undelivered replies.
    const inSlice = (message: OwnerThreadMessage) =>
      inView(message)
      && (awaiting === undefined || awaiting.has(message.id))
      && (filter?.undelivered !== true || undelivered.has(message.id))
      && (mirrorPending === undefined || mirrorPending.has(message.id));
    // `matched` is the filtered total before the `-cap` slice and `omitted`
    // the matched messages that slice left out — the same honest-truncation
    // pair every other paged bus and comms read reports, so a `--limit`
    // page can never pass a truncated slice off as the whole view.
    // Archived messages stay outside the live window the slice reads.
    const slice = state.messages.filter(inSlice);
    const matched = slice.length;
    const messages = slice.slice(-cap);
    const receiptRead = readReceiptsDetailed(options.runsDir, messages.filter(m => m.direction === 'outbound').map(m => m.id));
    // Two folds read the same bounded tail — the join over the shown
    // outbound ids and the undelivered scan over every recorded reply — so
    // the view's coverage is the worse of the two: either read vacuous on
    // an empty id set still reports the other's partial window, never a
    // complete verdict the marks did not earn.
    const receiptsCoverage = {
      truncated: receiptRead.truncated || undeliveredRead.coverage.truncated,
      skipped: Math.max(receiptRead.skipped, undeliveredRead.coverage.skipped),
    };
    return {
      schema: 'comms.owner-thread.v1', threadId: OWNER_THREAD_ID, messages,
      receipts: receiptRead.receipts,
      receiptsCoverage,
      awaitingReply: awaitingReplyMessages(state).filter(inSlice).map(message => message.id),
      undeliveredReplies: state.messages.filter(message => undelivered.has(message.id) && inSlice(message)).map(message => message.id),
      mirrorPending: mirrorPendingMessages.filter(inSlice).map(message => message.id),
      matched,
      omitted: matched - messages.length,
    };
  } catch {
    return { schema: 'comms.owner-thread.v1', threadId: OWNER_THREAD_ID, messages: [], receipts: {}, awaitingReply: null, undeliveredReplies: null, mirrorPending: null, unavailable: true, matched: null, omitted: null, receiptsCoverage: null };
  }
}

/**
 * The view shape `ownerThreadViewLines` renders — every member of the
 * `readOwnerThread` union plus the `--new-only` watch snapshot's
 * filtered-subset projection, whose rows, receipt join and
 * awaiting/undelivered/mirror marks cover only the emitted selection while
 * `matched`/`omitted` still report the whole filtered view (or stay null on
 * the unavailable member).
 */
export interface OwnerThreadFrameView {
  messages: readonly OwnerThreadMessage[];
  receipts: OwnerThreadReceipts;
  awaitingReply: readonly string[] | null;
  undeliveredReplies: readonly string[] | null;
  mirrorPending: readonly string[] | null;
  matched: number | null;
  omitted: number | null;
  receiptsCoverage: DeliveryReceiptCoverage | null;
  unavailable?: true;
}

/**
 * The one human rendering of a `comms.owner-thread.v1` view: each message as
 * `seq at channel direction text` with its `[awaiting reply]`,
 * `[undelivered]`, `[mirror pending]` and per-channel `channel:state`
 * receipt annotations, then the `matched=<n> omitted=<n>` honest-truncation
 * footer and the `note: delivery-receipts tail partial` coverage line —
 * exactly the lines `phm comms thread` prints and `--frame` wraps, so the
 * fleet spelling `ashlr fleet owner-thread` renders through this same
 * helper and the two surfaces can never disagree. An unreadable thread
 * answers its own `(owner thread unavailable)` line and an empty one
 * `(empty)` — never an invented conversation — and a view whose
 * `matched`/`omitted` are null (the unavailable member) prints no footer.
 */
export function ownerThreadViewLines(view: OwnerThreadFrameView): string[] {
  const awaiting = new Set(view.awaitingReply ?? []);
  const undelivered = new Set(view.undeliveredReplies ?? []);
  const mirrorPending = new Set(view.mirrorPending ?? []);
  const lines = view.messages.map(message => {
    const line = `${message.seq} ${message.at} ${message.channel} ${message.direction} ${message.text}`;
    const mirror = mirrorPending.has(message.id) ? ' [mirror pending]' : '';
    if (message.direction === 'inbound') return `${line}${awaiting.has(message.id) ? ' [awaiting reply]' : ''}${mirror}`;
    const marker = undelivered.has(message.id) ? ' [undelivered]' : '';
    const perChannel = view.receipts[message.id];
    if (!perChannel) return `${line}${marker}${mirror}`;
    const states = Object.entries(perChannel).sort(([a], [b]) => a.localeCompare(b))
      .map(([channel, receipt]) => `${channel}:${receipt.state}`);
    return `${line}${marker}${states.length ? ` [${states.join(' ')}]` : ''}${mirror}`;
  });
  // `matched`/`omitted` are the filtered total before the --limit cap and
  // the matched messages that cap left out — the same honest-truncation
  // footer every other paged bus and comms read prints, so a capped page
  // never passes a truncated slice off as the whole view. An unreadable
  // thread reports matched: null/omitted: null and names its own
  // unavailable state, never an invented count.
  const footer = 'unavailable' in view ? null : `matched=${view.matched} omitted=${view.omitted}`;
  // The receipts join and the undelivered mark fold from the same bounded
  // delivery-receipts tail — when its coverage is partial a 'delivered'
  // receipt may sit outside the window, so the human read names the gap
  // the way `phm channels` names its own partial tail.
  const coverageNote = !('unavailable' in view) && view.receiptsCoverage !== null
    && (view.receiptsCoverage.truncated || view.receiptsCoverage.skipped > 0)
    ? 'note: delivery-receipts tail partial — receipt states and undelivered marks cover the retained window only' : null;
  const shown = 'unavailable' in view ? ['(owner thread unavailable)']
    : lines.length > 0 ? lines : ['(empty)'];
  return [...shown, ...(footer === null ? [] : [footer]), ...(coverageNote === null ? [] : [coverageNote])];
}

/** One live inbound owner message no recorded outbound reply cites. */
export interface OwnerAwaitingReply {
  /** Thread message id (`m<seq>`). */
  id: string;
  /** The inbound's idempotency key — the value `send-owner --reply-to` accepts. */
  idempotencyKey: string;
  channel: OwnerChannel;
  /** ISO time the owner message landed. */
  at: string;
  /** Stored message text; scrubbed at intake, never a secret value. */
  text: string;
}

export type OwnerAwaitingReplies =
  | { status: 'ok'; items: OwnerAwaitingReply[];
      /** Coverage of the archived-window scan behind `items` — `skipped > 0`
       * means an archive the scan could not use may hold an unanswered
       * inbound or a reply citation, so `items` is a floor over readable
       * archives; null when the archive scan itself failed and the archived
       * side of the thread is unknown. */
      archivesCoverage: OwnerThreadArchiveCoverage | null }
  | { status: 'unavailable' };

/**
 * The item-level form of the awaiting-reply mark, whole thread: every
 * inbound owner message in thread order — the archived window
 * `scanOwnerThreadArchives` could prove first (every archived seq sits below
 * the live base), then the live window — with the
 * fields a pending-comms surface needs. An unanswered inbound that rotated
 * out of the live cap still lists here and stays answerable through
 * `send-owner --reply-to`, so its mark can never hide behind rotation. A
 * reply citation recorded after rotation still clears it — citations fold
 * from both windows. An unreadable thread reports `unavailable` — never an
 * empty list passed off as fact. `archivesCoverage` reports how much of the
 * archive set the fold could prove: `skipped > 0` or null means `items` is
 * a floor over the live window and readable archives, not the whole
 * thread's verdict.
 */
export function readOwnerAwaitingReplies(options: { runsDir: string }): OwnerAwaitingReplies {
  try {
    const state = readState(options);
    let archived: OwnerThreadMessage[] = [];
    let archivesCoverage: OwnerThreadArchiveCoverage | null = null;
    try {
      const scan = scanOwnerThreadArchives(options);
      archivesCoverage = scan.coverage;
      archived = archivedAwaitingMessages(state, scan);
    } catch { /* archive coverage unknown: the live marks still stand proven */ }
    return {
      status: 'ok',
      // Archived seqs all sit below the live base, so archived-then-live is
      // already thread order.
      items: [...archived, ...awaitingReplyMessages(state)].map(message => ({
        id: message.id,
        idempotencyKey: message.idempotencyKey,
        channel: message.channel,
        at: message.at,
        text: message.text,
      })),
      archivesCoverage,
    };
  } catch {
    return { status: 'unavailable' };
  }
}

/** One fanout destination of a recorded reply that delivery evidence cannot confirm reached the owner. */
export interface OwnerUndeliveredDestination {
  channel: OwnerChannel;
  /** The latest recorded attempt state; 'unknown' when neither the thread nor the bounded receipt journal proves an outcome. */
  state: 'failed' | 'pending' | 'unknown';
  /** The scrubbed receipt reason on a failed attempt; null otherwise. */
  reason: string | null;
}

/** A recorded outbound reply (`replyTo` set, `fanout` declared) with at least one destination not confirmed delivered. */
export interface OwnerUndeliveredReply {
  /** Thread message id (`m<seq>`). */
  id: string;
  /** The reply's idempotency key — resending the same text under it retries only unconfirmed destinations. */
  idempotencyKey: string;
  /** Idempotency key of the inbound owner message this reply answers — the `--reply-to` value a resend needs. */
  replyTo: string;
  /** ISO time the reply was recorded. */
  at: string;
  /** Stored reply text; scrubbed at intake, never a secret value. */
  text: string;
  /** Fanout destinations without confirmed delivery, in fanout order. */
  destinations: OwnerUndeliveredDestination[];
}

export type OwnerUndeliveredReplies =
  | { status: 'ok'; items: OwnerUndeliveredReply[];
      /** Coverage of the bounded delivery-receipts tail the items were
       * folded from — `truncated`/`skipped` mean a reply's 'delivered'
       * receipt may sit beyond the window or inside a damaged row, so an
       * item (or an absent one) is decided on partial evidence. */
      receiptsCoverage: DeliveryReceiptCoverage }
  | { status: 'unavailable' };

/**
 * Recorded replies whose fanout is not fully delivered — the delivery side of
 * the awaiting-reply mark. `awaitingReplyMessages` counts an inbound answered
 * once any outbound reply cites it, even when every channel refused the send;
 * this read is where that gap stays visible. A destination counts as
 * delivered when the thread's own sent-mark (`deliveries[<key>:<channel>]`)
 * or the latest receipt journal row says so — the sent-mark survives receipt
 * journal rotation, and a rotated or crashed-away row reads 'unknown',
 * never delivered. Hellos carry no `replyTo` and live notices are excluded
 * by `recordedReplies`: neither was a reply to a waiting owner message, and
 * their own receipts report their delivery. The receipt journal read is the
 * same bounded tail every consumer shares, so the items come back with its
 * `DeliveryReceiptCoverage`: on a truncated or damaged window an item is a
 * maybe-false-positive — the 'delivered' receipt it lacks may sit beyond
 * the bound — and the coverage says so rather than passing the fold off as
 * the whole journal. A thread with no recorded replies never reads the
 * journal at all: no receipt could change the answer, so the coverage is
 * vacuously complete. An unreadable thread reports `unavailable` — never
 * an empty list passed off as fact.
 */
function undeliveredReplyItems(state: ThreadState, runsDir: string): { items: OwnerUndeliveredReply[]; coverage: DeliveryReceiptCoverage } {
  const replies = recordedReplies(state).filter(message => Array.isArray(message.fanout) && message.fanout.length > 0);
  if (replies.length === 0) return { items: [], coverage: { truncated: false, skipped: 0 } };
  const receiptRead = readReceiptsDetailed(runsDir, replies.map(message => message.id));
  const receipts = receiptRead.receipts;
  const items: OwnerUndeliveredReply[] = [];
  for (const message of replies) {
    const channels = [...new Set(message.fanout!.filter(isOwnerChannel))];
    if (channels.length === 0) continue;
    const perChannel = receipts[message.id] ?? {};
    const destinations: OwnerUndeliveredDestination[] = [];
    for (const channel of channels) {
      const receipt = perChannel[channel];
      if (state.deliveries[`${message.idempotencyKey}:${channel}`] === 'sent' || receipt?.state === 'delivered') continue;
      destinations.push({
        channel,
        state: receipt?.state === 'failed' || receipt?.state === 'pending' ? receipt.state : 'unknown',
        reason: receipt?.state === 'failed' && typeof receipt.reason === 'string' ? receipt.reason : null,
      });
    }
    if (destinations.length > 0) {
      items.push({
        id: message.id, idempotencyKey: message.idempotencyKey,
        replyTo: message.replyTo!, at: message.at, text: message.text, destinations,
      });
    }
  }
  return { items, coverage: { truncated: receiptRead.truncated, skipped: receiptRead.skipped } };
}

/**
 * The item-level form of the undelivered-reply read: every live recorded
 * reply with at least one unconfirmed fanout destination, in thread order.
 * Resending the same text with `--reply-to <replyTo>` and
 * `--idempotency-key <idempotencyKey>` reproduces the reply identity —
 * explicit or derived key alike — and retries only the destinations still
 * unconfirmed. `receiptsCoverage` reports the bounded delivery-receipts
 * tail the items were folded from: on a truncated or damaged window an
 * item is decided on partial evidence — the 'delivered' receipt it lacks
 * may sit beyond the bound — so consumers can mark the list a floor of
 * proven gaps rather than the whole ledger's verdict.
 */
export function readOwnerUndeliveredReplies(options: { runsDir: string }): OwnerUndeliveredReplies {
  try {
    const read = undeliveredReplyItems(readState(options), options.runsDir);
    return { status: 'ok', items: read.items, receiptsCoverage: read.coverage };
  } catch {
    return { status: 'unavailable' };
  }
}

/** One recorded bus-mirror debt: an idempotency key whose bus post never confirmed, resolved against the live window. */
export interface OwnerMirrorPendingEntry {
  /** The message's idempotency key — `ot-<key>` is the envelope id the mirror posts under. */
  idempotencyKey: string;
  /** The live message still carrying this key; null when it already rotated
   * to the archives — the next thread write drops the debt unposted, so the
   * bus never saw it and no live message resolves it. */
  message: {
    /** Thread message id (`m<seq>`). */
    id: string;
    channel: OwnerChannel;
    direction: 'inbound' | 'outbound';
    /** ISO time the message was recorded. */
    at: string;
    /** Stored message text; scrubbed at intake, never a secret value. */
    text: string;
  } | null;
}

export type OwnerMirrorPendingRead =
  | { status: 'ok'; entries: OwnerMirrorPendingEntry[] }
  | { status: 'unavailable' };

/**
 * The item-level form of the `pendingMirror` mark `readOwnerCommsStatus`
 * counts: every recorded idempotency key whose bus mirror post never
 * confirmed — `posted`/`duplicate` clears a key, `invalid`/`conflict` drops
 * it, and any other outcome (a full, contended or unreadable bus store)
 * keeps it for the next thread write's `flushPendingMirrors` retry. Entries
 * come back in the store's own order — the order the debts were recorded —
 * each resolved to its live message so a surface can name which owner
 * traffic the fleet's bus reads cannot see; a key whose message already
 * rotated resolves `message: null`, the residue the next write drops
 * unposted. The entry count is exactly the `pendingMirrors` count the
 * status read reports, so the surfaces can never disagree. An unreadable
 * thread reports `unavailable` — never an empty debt list passed off as
 * fact.
 */
export function readOwnerMirrorPending(options: { runsDir: string }): OwnerMirrorPendingRead {
  try {
    const state = readState(options);
    const live = new Map(state.messages.map(message => [message.idempotencyKey, message]));
    return {
      status: 'ok',
      entries: (state.pendingMirror ?? []).map(idempotencyKey => {
        const message = live.get(idempotencyKey);
        return {
          idempotencyKey,
          message: message === undefined ? null : {
            id: message.id, channel: message.channel, direction: message.direction,
            at: message.at, text: message.text,
          },
        };
      }),
    };
  } catch {
    return { status: 'unavailable' };
  }
}

export function readOwnerCommsStatus(options: OwnerThreadOptions): OwnerCommsStatus {
  const kill = halted(options);
  const hold = paused(options);
  let messages: number | null = null;
  let awaitingReply: number | null = null;
  let undeliveredReplies: number | null = null;
  let pendingMirrors: number | null = null;
  let receiptsCoverage: DeliveryReceiptCoverage | null = null;
  let archivesCoverage: OwnerThreadArchiveCoverage | null = null;
  try {
    const state = readState(options);
    messages = (state.base ?? 0) + state.messages.length;
    let archivedAwaiting = 0;
    try {
      const scan = scanOwnerThreadArchives(options);
      archivesCoverage = scan.coverage;
      archivedAwaiting = archivedAwaitingMessages(state, scan).length;
    } catch { /* archive coverage unknown: awaitingReply stays the proven live count */ }
    awaitingReply = awaitingReplyIds(state).length + archivedAwaiting;
    const undelivered = undeliveredReplyItems(state, options.runsDir);
    undeliveredReplies = undelivered.items.length;
    receiptsCoverage = undelivered.coverage;
    pendingMirrors = state.pendingMirror?.length ?? 0;
  } catch { /* unreadable thread: all counts stay null, never a fabricated 0 */ }
  // The PLAN-LOG reply ledger is a separate store from the thread, so it
  // keeps its own try: an unreadable ledger degrades only this count and a
  // damaged thread never hides it. 'missing' is a verified-absent file —
  // no send was ever recorded, a real 0; 'unavailable' stays null.
  let pendingPlanReplies: number | null = null;
  try {
    const ledger = readOwnerReplyLedger(options.runsDir);
    pendingPlanReplies = ledger.status === 'ok' ? ledger.pending.length
      : ledger.status === 'missing' ? 0 : null;
  } catch { /* unreadable ledger: stays null, never a fabricated 0 */ }
  return {
    schema: 'comms.owner-thread.status.v1',
    claimKey: OWNER_THREAD_CLAIM_KEY,
    threadId: OWNER_THREAD_ID,
    kill, paused: hold, messages, awaitingReply, undeliveredReplies, pendingMirrors,
    receiptsCoverage, archivesCoverage, pendingPlanReplies,
    adapters: listAdapterStatus(options.settings, kill, hold),
    replyGap: teammateReplyGapFromInbox(clock(options), options.runsDir),
  };
}

/**
 * The one human rendering of a `comms.owner-thread.status.v1` rollup:
 * the `owner thread:`/`kill:`/`awaiting reply:`/`undelivered replies:`/
 * `pending bus mirrors:`/`pending plan replies:` count lines — every
 * count printing `unknown` when the read could not prove it, never an
 * invented 0 — then the two coverage notes (a partial delivery-receipts
 * tail and an unproven archive window each named, never silently
 * folded into the counts) and one `  <channel>: enabled|disabled —
 * <reason>` line per owner adapter with its `    next:` step when one
 * is owed. Exactly the lines `phm comms status`'s owner-status view
 * prints and the fleet spelling `ashlr fleet comms-status` renders
 * through this same helper, so the surfaces can never disagree; an
 * unreadable thread still answers its own null-count lines — unknown
 * stays unknown — and the secret handle names adapters carry are
 * names, never values.
 */
export function ownerCommsStatusLines(status: OwnerCommsStatus): string[] {
  const lines = [
    `owner thread: ${status.threadId} (messages: ${status.messages ?? 'unknown'})`,
    `kill: ${status.kill}  paused: ${status.paused}`,
    `awaiting reply: ${status.awaitingReply ?? 'unknown'}`,
    `undelivered replies: ${status.undeliveredReplies ?? 'unknown'}`,
    `pending bus mirrors: ${status.pendingMirrors ?? 'unknown'}`,
    `pending plan replies: ${status.pendingPlanReplies ?? 'unknown'}`,
  ];
  if (status.receiptsCoverage !== null && (status.receiptsCoverage.truncated || status.receiptsCoverage.skipped > 0)) {
    lines.push('  note: delivery-receipts tail partial — the undelivered count may overstate proven gaps');
  }
  if (status.awaitingReply !== null && (status.archivesCoverage === null || status.archivesCoverage.skipped > 0)) {
    lines.push('  note: owner-thread archives partial — the awaiting count covers the live window and readable archives only');
  }
  // The per-teammate reply-gap rollup --json embeds and the unified inbox
  // itemizes: a proven 'late' row names its unanswered backlog and the
  // synthetic 'unknown' row means the bounded teammate-store read could
  // not prove coverage. 'ok' rows carry no debt, so a quiet read stays quiet.
  for (const gap of status.replyGap) {
    if (gap.state === 'late' && gap.unansweredCount > 0) {
      lines.push(`${gap.teammate} replies: late — ${gap.unansweredCount} unanswered, oldest waiting ${plainAge(Math.max(0, gap.oldestUnansweredMs))}`);
    } else if (gap.state === 'unknown') {
      lines.push('teammate replies: unknown \u2014 bounded teammate-store read could not prove coverage');
    }
  }
  for (const adapter of status.adapters) {
    lines.push(`  ${adapter.id}: ${adapter.enabled ? 'enabled' : 'disabled'} — ${adapter.reason}`);
    if (adapter.nextStep !== null) lines.push(`    next: ${adapter.nextStep}`);
  }
  return lines;
}

/** Best-effort copy of an authenticated receipt. Failures never change the caller's receipt. */
export async function noteOwnerReceipt(input: OwnerInboundInput, options: OwnerThreadOptions): Promise<void> {
  try {
    const mailbox = input.channel === 'imessage' ? options.mailbox : { accept: async () => ({ status: 'accepted' as const }) };
    await acceptOwnerInbound(input, { ...options, ...(mailbox ? { mailbox } : {}) });
  } catch { /* The existing leader receipt stays authoritative. */ }
}

/** Pull one configured adapter. Halted adapters do not call the transport. */
export async function pullOwnerChannel(channel: OwnerChannel, options: OwnerThreadOptions): Promise<OwnerThreadResult[]> {
  if (halted(options) || paused(options)) return [{ status: 'halted', reason: 'Adapters are halted.' }];
  const gate = adapterStatus(channel, options.settings, halted(options), paused(options));
  if (!gate.enabled && !gate.configured) return [{ status: 'refused', reason: gate.reason }];
  const transport = options.transports?.[channel];
  if (!transport) return [{ status: 'refused', reason: 'No transport is attached for this channel.' }];
  if (typeof transport.pull !== 'function') {
    return [{ status: 'refused', reason: 'No pull source is attached for this channel.' }];
  }
  if (halted(options) || paused(options)) return [{ status: 'halted', reason: 'Adapters are halted.' }];
  let batch: OwnerInbound[];
  try { batch = await transport.pull(); } catch { return [{ status: 'unavailable', reason: 'Channel transport is unavailable.' }]; }
  const results: OwnerThreadResult[] = [];
  for (const item of batch) {
    results.push(await acceptOwnerInbound({ ...item, channel }, options));
  }
  return results;
}

/**
 * Record a local-only notice in the owner thread, without invoking transports.
 * The record lands on the desktop surface — the channel `postOwnerNotice`
 * already uses for leader-originated local posts — never a phone channel it
 * was not delivered on: an `imessage` (or any remote) outbound here would
 * claim a send that never happened and read as proof that channel already
 * carried an outbound.
 */
export async function postOwnerThreadNotice(text: string, idempotencyKey: string, options: OwnerThreadOptions): Promise<OwnerThreadResult> {
  const clean = cleanText(text);
  if (!clean || !KEY.test(idempotencyKey)) return { status: 'refused' };
  try {
    return await transaction(options, async state => {
      if (state.archivedKeys?.includes(keyDigest(idempotencyKey)) || state.messages.some(m => m.idempotencyKey === idempotencyKey)) {
        return { status: 'duplicate' as const };
      }
      const stored = appendMessage(state, { idempotencyKey, channel: 'desktop', senderId: 'leader', direction: 'outbound', at: new Date(clock(options)).toISOString(), text: clean, fanout: ['desktop'], localNotice: true });
      mirror(options, state, stored);
      return { status: 'accepted' as const, seq: stored.seq };
    });
  } catch { return { status: 'unavailable' }; }
}
