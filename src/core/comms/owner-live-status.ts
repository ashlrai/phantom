/**
 * Why each phone channel is on or off, and the one step that changes it
 * (`phm owner-live status`, schema owner-live.status.v1). Built only on the
 * owner adapter gate (adapterStatus) plus the same confirmation and team
 * checks sendOwnerReply enforces, so the answer here is the answer the send
 * path gives. Ids, numbers, addresses and tokens are never returned: every
 * binding reads "set" or "not set".
 */
import { OWNER_SECRET_HANDLES, adapterStatus, busIdentity, type OwnerSecretChannel, type OwnerThreadSettings } from './owner-channel.js';
import type { OwnerChannel } from './leader-mailbox.js';
import type { OwnerPairStatusV1 } from './owner-pair.js';
import type { OwnerReplyLedgerRead } from './owner-reply-ledger.js';
import { ownerLiveReplyReceiptCovers, type OwnerLiveReplyLedgerRead } from './owner-live-reply-ledger.js';

export const PHONE_CHANNELS = ['telegram', 'email', 'imessage', 'slack'] as const satisfies readonly OwnerChannel[];
export type PhoneChannel = typeof PHONE_CHANNELS[number];
export type OwnerLiveState = 'on' | 'off' | 'not-set-up';

export interface OwnerLiveChannelStatus {
  channel: PhoneChannel;
  state: OwnerLiveState;
  /** One plain sentence: why it is on or off. */
  reason: string;
  /** The config file and key (or binding) that decides it. */
  decidedBy: { file: string; key: string; value: 'set' | 'not set' }[];
  /** The single step that turns it on; null when already on. */
  nextStep: string | null;
}

/**
 * The plan-reply ledger's health as the status read reports it — the
 * `<runsDir>/leader/owner-reply.json` per-entry send state `phm owner reply`
 * and the owner-live tick's plan-reply leg write. `state` mirrors the
 * ledger read's own verdict: 'missing' a verified-absent file (no send was
 * ever recorded, so a real 0 pending), 'ok' a readable validated ledger,
 * 'unavailable' a file that exists but cannot be read, parsed or validated —
 * a pending send it may hide stays unknown, never an empty ledger passed off
 * as fact. `pending` counts the entries still marked 'pending': sends whose
 * deliver never confirmed, each of which blocks its own resend until
 * reconciled — the same unconfirmed set the unified inbox's `owner-reply`
 * source itemizes. Null unless `state` is 'ok': on 'missing' the count is a
 * proven 0, on 'unavailable' it is unknown rather than invented.
 */
export interface OwnerLiveReplyStatus {
  state: 'missing' | 'ok' | 'unavailable';
  pending: number | null;
}

/** Shape the owner-reply ledger read into the status field — the same
 * missing/ok/unavailable verdict `readOwnerReplyLedger` returns, with the
 * pending count carried only when the ledger proved it. */
export function ownerLiveReplyStatus(read: OwnerReplyLedgerRead): OwnerLiveReplyStatus {
  if (read.status === 'unavailable') return { state: 'unavailable', pending: null };
  if (read.status === 'missing') return { state: 'missing', pending: 0 };
  return { state: 'ok', pending: read.pending.length };
}

export interface OwnerLiveStatusV1 {
  schema: 'owner-live.status.v1';
  /** True when at least one channel is on. */
  anyOn: boolean;
  /** One line for a panel row, e.g. "Phone updates: off (iMessage not set up)". */
  line: string;
  channels: OwnerLiveChannelStatus[];
  /** The iMessage pairing, when the caller read it: not paired / waiting for YES / paired. */
  pair?: OwnerPairStatusV1;
  /** The plan-reply ledger leg, when the caller read it: unconfirmed 'pending'
   *  sends the owner-reply ledger still records. Absent means the caller did
   *  not consult the ledger — never "no pending". */
  reply?: OwnerLiveReplyStatus;
  /** The phone-push leg, when the caller read it: the hourly newest-leader-reply
   *  dedupe/delivery ledger (`owner-live-reply.json`). Absent means the caller
   *  did not consult it — never "no pending". */
  phoneReply?: OwnerLivePhoneReplyStatus;
}

/**
 * The phone-push ledger's coverage as the status read reports it — the
 * `<runsDir>/leader/owner-live-reply.json` state `sendLeaderReplyToPhone`
 * writes each hourly tick: reply-text hashes plus the per-channel delivery
 * receipts that prove a send or duplicate landed. `state` mirrors the
 * ledger read's own verdict: 'missing' a verified-absent file (no reply
 * was ever recorded, so a real empty coverage), 'ok' a readable validated
 * ledger, 'unavailable' a file that exists but cannot be read, parsed or
 * validated — a pending delivery it may hide stays unknown, never an
 * empty ledger passed off as fact. `delivered`/`pending` cover the newest
 * tracked reply hash against the channels currently on: a channel counts
 * delivered when its name or its destination fingerprint sits in the
 * hash's receipts — the send path's own pending rule — so `pending` names
 * exactly the on-channels the next tick still owes a confirmed send.
 * Hashes, destination fingerprints, owner ids and reply text never leave
 * the read: channel names and counts only. All fields are null unless
 * `state` is 'ok'; on 'missing' the empty lists and 0 tracked are proven,
 * on 'unavailable' they are unknown rather than invented.
 */
export interface OwnerLivePhoneReplyStatus {
  state: 'missing' | 'ok' | 'unavailable';
  /** Epoch ms of the last confirmed channel send; null unless 'ok' recorded one. */
  lastSentAt: number | null;
  /** Reply hashes the dedupe ledger still tracks; null unless 'ok'. */
  tracked: number | null;
  /** Clock-recovery marker epoch ms when the ledger recorded one; otherwise null. */
  recoveryAt: number | null;
  /** On-channels holding a confirmed receipt for the newest tracked reply; null unless 'ok'. Empty when the ledger tracks no reply yet. */
  delivered: PhoneChannel[] | null;
  /** On-channels still owed a confirmed receipt for the newest tracked reply; null unless 'ok'. */
  pending: PhoneChannel[] | null;
}

/** Shape the phone-push ledger read into the status field — the same
 * missing/ok/unavailable verdict `readOwnerLiveReplyLedger` returns, with
 * the newest tracked hash's per-on-channel coverage joined through the
 * send path's own receipt rule. */
export function ownerLivePhoneReplyStatus(
  read: OwnerLiveReplyLedgerRead,
  settings: OwnerThreadSettings,
  onChannels: readonly PhoneChannel[],
): OwnerLivePhoneReplyStatus {
  if (read.status === 'unavailable') {
    return { state: 'unavailable', lastSentAt: null, tracked: null, recoveryAt: null, delivered: null, pending: null };
  }
  if (read.status === 'missing') {
    return { state: 'missing', lastSentAt: null, tracked: 0, recoveryAt: null, delivered: [], pending: [] };
  }
  const state = read.state;
  const newest = state.hashes[state.hashes.length - 1];
  const receipts = newest === undefined ? [] : (state.delivered[newest] ?? []);
  const delivered: PhoneChannel[] = [];
  const pending: PhoneChannel[] = [];
  if (newest !== undefined) {
    for (const channel of onChannels) {
      (ownerLiveReplyReceiptCovers(receipts, channel, settings.owners[channel]) ? delivered : pending).push(channel);
    }
  }
  return {
    state: 'ok',
    lastSentAt: state.lastSentAt,
    tracked: state.hashes.length,
    recoveryAt: state.recoveryAt ?? null,
    delivered,
    pending,
  };
}

const NETWORK = '~/.ashlr/agent-network.toml';
const ADAPTERS = '~/.ashlr/comms/owner-adapters.toml';
const COMMS = '~/.ashlr/comms.toml';
const NAME: Record<PhoneChannel, string> = { telegram: 'Telegram', email: 'Email', imessage: 'iMessage', slack: 'Slack' };
const ownerKey = (channel: PhoneChannel): string => `[mason] { channel = "${channel}", id = <Mason's ${NAME[channel]} id> }`;

/** True when the owner id for the channel is also a team identity, as sendOwnerReply requires. */
function bound(channel: PhoneChannel, settings: OwnerThreadSettings): boolean {
  const id = settings.owners[channel];
  if (!id) return false;
  const want = busIdentity(channel, id);
  return settings.team.some(t => t.channel === want.channel && t.id === id);
}

export function readOwnerLiveStatus(settings: OwnerThreadSettings, hold: { halted: boolean; paused: boolean }, pair?: OwnerPairStatusV1, reply?: OwnerLiveReplyStatus, phoneReply?: OwnerLiveReplyLedgerRead): OwnerLiveStatusV1 {
  const channels = PHONE_CHANNELS.map((channel): OwnerLiveChannelStatus => {
    const gate = adapterStatus(channel, settings, hold.halted, hold.paused);
    const idSet = Boolean(settings.owners[channel]);
    const decidedBy: OwnerLiveChannelStatus['decidedBy'] = [
      { file: NETWORK, key: ownerKey(channel), value: idSet ? 'set' : 'not set' },
    ];
    if (channel === 'imessage') {
      decidedBy.push({ file: ADAPTERS, key: '[imessage] bridge = "loopback"', value: settings.imessageBridge === 'loopback' ? 'set' : 'not set' });
    } else {
      decidedBy.push({ file: ADAPTERS, key: `[${channel}] secretHandle = "${OWNER_SECRET_HANDLES[channel as OwnerSecretChannel]}"`, value: settings.secretHandles[channel as OwnerSecretChannel] ? 'set' : 'not set' });
    }
    decidedBy.push({ file: COMMS, key: 'confirmedByMason = true (Mason confirms the owner)', value: settings.confirmed ? 'set' : 'not set' });
    const base = { channel, decidedBy };
    if (hold.halted || hold.paused) {
      return { ...base, state: 'off', reason: `${NAME[channel]} is held: ${gate.reason}`, nextStep: 'Remove ~/.ashlr/KILL or resume comms.' };
    }
    if (channel === 'imessage' && settings.imessageBridge === 'loopback' && !idSet) {
      // The bridge is on; only Mason's own handle is missing. Nothing is sent until it is paired.
      if (pair?.state === 'waiting') return { ...base, state: 'not-set-up', reason: `waiting for your YES (sent to ${pair.sent ?? 1})`, nextStep: 'Reply YES to the text on your phone' };
      if (pair?.state === 'unknown') return { ...base, state: 'not-set-up', reason: 'pairing state unreadable', nextStep: 'Repair or remove ~/.ashlr/comms/owner-pair.json, then run phm owner pair status' };
      return { ...base, state: 'not-set-up', reason: 'iMessage on, but no verified Mason handle: run phm owner pair imessage', nextStep: 'phm owner pair imessage' };
    }
    if (!gate.configured) {
      return { ...base, state: 'not-set-up', reason: `${NAME[channel]} not set up: ${gate.reason.replace(/\.$/, '')}.`, nextStep: gate.nextStep };
    }
    if (!settings.confirmed) {
      return { ...base, state: 'off', reason: `${NAME[channel]} is set up but Mason has not confirmed it.`, nextStep: `Confirm in the desktop Comms panel, or set confirmedByMason = true in ${COMMS}.` };
    }
    if (!bound(channel, settings)) {
      return { ...base, state: 'off', reason: `${NAME[channel]} owner id is not in the team list, so nothing is sent.`, nextStep: `Add the same ${NAME[channel]} id under [team] in ${NETWORK}.` };
    }
    return { ...base, state: 'on', reason: `${NAME[channel]} is on and bound to Mason.`, nextStep: null };
  });
  const anyOn = channels.some(c => c.state === 'on');
  // iMessage is the route Mason reads first, so it names the row when it is off.
  const worst = channels.find(c => c.channel === 'imessage' && c.state !== 'on') ?? channels.find(c => c.state === 'not-set-up') ?? channels.find(c => c.state !== 'on');
  const waiting = worst?.channel === 'imessage' && worst.reason.startsWith('waiting for your YES');
  const line = anyOn
    ? `Phone updates: on (${channels.filter(c => c.state === 'on').map(c => NAME[c.channel]).join(', ')})`
    : waiting ? `Phone updates: ${worst.reason}`
    : `Phone updates: off (${worst ? `${NAME[worst.channel]} ${worst.state === 'not-set-up' ? 'not set up' : 'held'}` : 'no channels'})`;
  const phone = phoneReply === undefined ? undefined
    : ownerLivePhoneReplyStatus(phoneReply, settings, channels.filter(c => c.state === 'on').map(c => c.channel));
  return { schema: 'owner-live.status.v1', anyOn, line, channels, ...(pair ? { pair } : {}), ...(reply ? { reply } : {}), ...(phone ? { phoneReply: phone } : {}) };
}
