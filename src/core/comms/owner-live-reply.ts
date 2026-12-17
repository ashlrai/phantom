/**
 * Default owner-live send: once a phone channel is on, the newest leader reply
 * (readLeaderReplies) goes to Mason, at most once an hour, and the same text
 * never twice (sha256 of the whitespace-normalised text). Only the verified
 * Mason binding is addressed: a channel counts only when readOwnerLiveStatus
 * says "on". State is one small file under the runs dir; it holds hashes and a
 * time, never message text or ids.
 */
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, mkdirSync, openSync, readSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { acquireLocalStoreLockWithOutcome, releaseLocalStoreLock } from '../fleet/local-store-lock.js';
import { ensurePrivateDirectory } from '../verse/preferences.js';
import type { LeaderReply } from '../fleet/mason-outbox.js';
import { PHONE_CHANNELS, readOwnerLiveStatus, type PhoneChannel } from './owner-live-status.js';
import { readOwnerThread, type OwnerThreadOptions } from './owner-thread.js';
import { latestArchivedOwnerInboundFor } from './owner-thread-archive.js';
import { fixedOwnerConfigDir, loadOwnerThreadSettings, type OwnerThreadSettings } from './owner-channel.js';
import { isPaused } from './pause.js';
import { killSwitchOn } from '../sandbox/policy.js';
import {
  OWNER_LIVE_REPLY_KEEP_HASHES,
  OWNER_LIVE_REPLY_LEDGER_FILE,
  OWNER_LIVE_REPLY_LEDGER_MAX_BYTES,
  ownerLiveReplyDestinationHash,
  parseOwnerLiveReplyState,
  type OwnerLiveReplyState,
} from './owner-live-reply-ledger.js';

export const OWNER_LIVE_REPLY_INTERVAL_MS = 60 * 60 * 1000;

export type OwnerLiveReplyReason = 'sent' | 'planned' | 'no-channel-on' | 'no-reply' | 'already-sent' | 'too-soon' | 'not-delivered' | 'halted';

export interface OwnerLiveReplyReport {
  reason: OwnerLiveReplyReason;
  sent: PhoneChannel[];
  planned: PhoneChannel[];
  /** Per-channel plain reason for channels that were not on. */
  skipped: { channel: PhoneChannel; reason: string }[];
}

export const replyHash = (text: string): string => createHash('sha256').update(text.replace(/\s+/g, ' ').trim()).digest('hex');

type StateRead = { kind: 'ready'; state: OwnerLiveReplyState } | { kind: 'unknown' };

// Only ENOENT is a first run; anything unreadable or malformed is unknown history (never sent from, never rewritten).
function readState(path: string): StateRead {
  const first: OwnerLiveReplyState = { lastSentAt: 0, hashes: [], delivered: {} };
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK); } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === 'ENOENT' ? { kind: 'ready', state: first } : { kind: 'unknown' };
  }
  let text: string;
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > OWNER_LIVE_REPLY_LEDGER_MAX_BYTES) return { kind: 'unknown' };
    // Read one extra byte to detect growth after fstat without ever reading unbounded data.
    const bytes = Buffer.allocUnsafe(OWNER_LIVE_REPLY_LEDGER_MAX_BYTES + 1);
    let length = 0;
    while (length < bytes.length) {
      const count = readSync(fd, bytes, length, bytes.length - length, null);
      if (count === 0) break;
      length += count;
    }
    if (length > OWNER_LIVE_REPLY_LEDGER_MAX_BYTES) return { kind: 'unknown' };
    text = bytes.subarray(0, length).toString('utf8');
  } catch { return { kind: 'unknown' }; } finally { try { closeSync(fd); } catch { /* best effort */ } }
  let raw: unknown = null;
  try { raw = JSON.parse(text); } catch { /* falls through to the shape check */ }
  // The ledger module owns the shape rule so the status read and this send
  // path can never disagree on what counts as unknown history.
  const state = parseOwnerLiveReplyState(raw, PHONE_CHANNELS);
  return state === null ? { kind: 'unknown' } : { kind: 'ready', state };
}

function writeState(dir: string, state: OwnerLiveReplyState): void {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, OWNER_LIVE_REPLY_LEDGER_FILE);
  writeFileSync(`${path}.tmp`, JSON.stringify(state));
  renameSync(`${path}.tmp`, path);
}

export async function sendLeaderReplyToPhone(
  options: OwnerThreadOptions,
  input: { apply: boolean; replies: readonly LeaderReply[]; halted: boolean; paused: boolean; readCurrentPolicy?: () => { settings: OwnerThreadSettings; halted: boolean; paused: boolean } },
): Promise<OwnerLiveReplyReport> {
  const now = (options.now ?? Date.now)();
  const status = readOwnerLiveStatus(options.settings, { halted: input.halted, paused: input.paused });
  const skipped = status.channels.filter(c => c.state !== 'on').map(c => ({ channel: c.channel, reason: c.nextStep ? `${c.reason} Next: ${c.nextStep}` : c.reason }));
  const on = status.channels.filter(c => c.state === 'on').map(c => c.channel);
  const done = (reason: OwnerLiveReplyReason, sent: PhoneChannel[] = [], planned: PhoneChannel[] = []): OwnerLiveReplyReport => ({ reason, sent, planned, skipped });
  if (input.halted || input.paused) return done('halted');
  if (on.length === 0) return done('no-channel-on');
  const newest = input.replies[0];
  if (!newest || !newest.text.trim()) return done('no-reply');
  const hash = replyHash(newest.text);
  const dir = join(options.runsDir, 'leader');
  let lock: ReturnType<typeof acquireLocalStoreLockWithOutcome> | undefined;
  if (input.apply) {
    try {
      ensurePrivateDirectory(dir);
      lock = acquireLocalStoreLockWithOutcome(join(dir, 'owner-live-reply.lock'), 0, { anchorPath: dir });
    } catch { return done('not-delivered'); }
    if (lock.state !== 'acquired') return done('not-delivered');
  }
  try {
    const read = readState(join(dir, OWNER_LIVE_REPLY_LEDGER_FILE));
    if (read.kind === 'unknown') return done('not-delivered');
    const state = read.state;
    const known = state.hashes.includes(hash);
    // A legacy hash has no destination evidence and must retain global dedupe.
    if (known && !Object.hasOwn(state.delivered, hash)) return done('already-sent');
    const pending = on.filter(channel => {
      const ownerId = options.settings.owners[channel];
      const receipts = state.delivered[hash] ?? [];
      return !receipts.includes(channel) && (!ownerId || !receipts.includes(ownerLiveReplyDestinationHash(channel, ownerId)));
    });
    if (known && pending.length === 0) return done('already-sent');
    if ((state.recoveryAt !== undefined && now < state.recoveryAt) || (state.recoveryAt === undefined && now < state.lastSentAt)) {
      if (input.apply) writeState(dir, { ...state, recoveryAt: now });
      return done('too-soon');
    }
    if (now - (state.recoveryAt ?? state.lastSentAt) < OWNER_LIVE_REPLY_INTERVAL_MS) return done('too-soon');
    const thread = readOwnerThread(options);
    if ('unavailable' in thread) return done('not-delivered');
    if (!input.apply) return done('planned', [], pending);
    // Slack needs the DM it last spoke in; every other channel needs only the owner id.
    const sent: PhoneChannel[] = [];
    const receipts: string[] = [];
    for (const channel of pending) {
      const transport = options.transports?.[channel];
      const ownerId = options.settings.owners[channel];
      if (!transport || !ownerId) continue;
      try {
        const current = input.readCurrentPolicy?.() ?? {
          settings: loadOwnerThreadSettings(fixedOwnerConfigDir()),
          halted: killSwitchOn(), paused: isPaused(),
        };
        const gate = readOwnerLiveStatus(current.settings, { halted: input.halted || options.halted === true || current.halted, paused: input.paused || options.paused === true || current.paused }).channels.find(c => c.channel === channel);
        if (!gate || gate.state !== 'on' || current.settings.owners[channel] !== ownerId) {
          skipped.push({ channel, reason: gate?.state !== 'on' ? (gate?.reason ?? 'Current policy unavailable.') : 'Owner destination changed.' });
          continue;
        }
      } catch {
        skipped.push({ channel, reason: 'Current policy unavailable.' });
        continue;
      }
      let ref = [...thread.messages].reverse().find(m =>
        m.direction === 'inbound' && m.channel === channel && m.senderId === ownerId && m.channelRef)?.channelRef;
      if (ref === undefined) {
        // Rotation preserves every message but moves it out of the live
        // window; the same per-channel newest-with-ref lookup over the
        // archives keeps Slack's required DM ref — and Telegram's
        // threading — alive after the inbound that carried it rotates.
        // An unreadable archive scan leaves the ref unset and the
        // transport's own refusal stays the honest answer.
        try {
          ref = latestArchivedOwnerInboundFor(options, channel, ownerId).message?.channelRef;
        } catch { /* archive discovery failed: deliver proceeds without a ref */ }
      }
      try {
        const destination = ownerLiveReplyDestinationHash(channel, ownerId);
        const result = await transport.deliver({ idempotencyKey: `owner-live-${hash.slice(0, 24)}-${destination.slice(7, 31)}`, text: newest.text, ownerId, ...(ref ? { channelRef: ref } : {}) });
        if (result.status === 'sent' || result.status === 'duplicate') { sent.push(channel); receipts.push(destination); }
      } catch { /* a failed channel is simply not counted */ }
    }
    const hashes = (known ? state.hashes : [...state.hashes, hash]).slice(-OWNER_LIVE_REPLY_KEEP_HASHES);
    const delivered = Object.fromEntries(hashes.filter(h => Object.hasOwn(state.delivered, h)).map(h => [h, state.delivered[h]!]));
    delivered[hash] = [...(state.delivered[hash] ?? []), ...receipts];
    writeState(dir, { lastSentAt: sent.length > 0 ? now : state.lastSentAt, hashes, delivered,
      ...(sent.length === 0 && state.recoveryAt !== undefined ? { recoveryAt: state.recoveryAt } : {}) });
    if (sent.length === 0) return done('not-delivered');
    return done('sent', sent);
  } finally {
    if (lock?.state === 'acquired') releaseLocalStoreLock(lock.lock);
  }
}
