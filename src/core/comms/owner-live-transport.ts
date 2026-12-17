/**
 * Production transports. They send only to the configured owner and never log
 * credential values. Email and Slack re-check the fixed ~/.ashlr owner; env
 * directory overrides are ignored. Tests inject fakes and do not send.
 *
 * None of them implements `pull`: every channel's inbound is push-based —
 * the per-channel bridges call `noteOwnerReceipt`/`acceptOwnerInbound`
 * directly — so a transport that claimed a pull would only ever return an
 * invented empty batch.
 */
import { parseSlackThreadRef, isSlackUserId, isSlackBotId, isSlackAuthorId, isSlackTeamId } from '../agents/slack-network.js';
import { loadConfigAt } from '../config.js';
import type { TelegramSendOpts, TelegramSendResult } from '../integrations/telegram.js';
import type { AshlrConfig } from '../types.js';
import { OWNER_SECRET_HANDLES, fixedOwnerConfigDir, fixedOwnerRunsDir, loadOwnerThreadSettings, type OwnerChannelTransport, type OwnerThreadSettings } from './owner-channel.js';
import type { OwnerChannel } from './leader-mailbox.js';

type SlackProbe = (method: string, input?: Record<string, unknown>) => Promise<Record<string, unknown>>;

export interface LiveTransportDeps {
  sendMail?: (message: { to: string; subject: string; body: string }) => Promise<{ ok: boolean }>;
  slackCall?: SlackProbe;
  telegramSend?: (text: string, opts: TelegramSendOpts | undefined, cfg: AshlrConfig) => Promise<TelegramSendResult>;
}

function refused(): { status: 'refused'; reason: string } {
  return { status: 'refused', reason: 'refused' };
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Slack owner id from the account home, or null. Does not follow `$HOME`. */
export function resolveLiveSlackOwnerId(): string | null {
  return loadOwnerThreadSettings(fixedOwnerConfigDir()).owners.slack ?? null;
}

/** iMessage handle from the account home's config.json, or null. Does not follow `$HOME`. */
export function resolveLiveIMessageHandle(): string | null {
  const handle = loadConfigAt(fixedOwnerConfigDir()).comms?.imessageHandle;
  return typeof handle === 'string' && handle.length > 0 ? handle : null;
}

/** The address Mail.app may receive, or null. Reads only the account home, not `$HOME`. */
export async function resolveLiveEmailRecipient(ownerId: string): Promise<string | null> {
  const fixed = loadOwnerThreadSettings(fixedOwnerConfigDir());
  const owner = fixed.owners.email;
  if (fixed.secretHandles.email !== OWNER_SECRET_HANDLES.email || !owner || ownerId !== owner || !owner.startsWith('email:')) return null;
  const address = owner.slice('email:'.length);
  const { readEmailDropConfig } = await import('./email-drop-config.js');
  const saved = await readEmailDropConfig(fixedOwnerRunsDir());
  if (!address || saved.state !== 'ok' || saved.config?.enabled === false || saved.config?.sendReplies !== true || !saved.config.from.includes(address)) return null;
  return address;
}

/**
 * True only for a 1:1 Slack DM whose two members are the configured owner and
 * this bot. Any other conversation, including a multi-member channel, is false.
 */
export async function proveOwnerDirectMessage(call: SlackProbe, channelRef: string, ownerId: string): Promise<boolean> {
  const ref = parseSlackThreadRef(channelRef);
  if (!ref || !ref.channelId.startsWith('D') || !isSlackUserId(ownerId)) return false;
  try {
    const info = await call('conversations.info', { channel: ref.channelId });
    if (info.ok === false) return false;
    const channel = info.channel;
    if (!record(channel) || channel.id !== ref.channelId || channel.is_im !== true || channel.is_mpim === true ||
        channel.is_shared === true || channel.is_ext_shared === true || channel.is_pending_ext_shared === true) return false;
    const members = await call('conversations.members', { channel: ref.channelId, limit: 100 });
    if (members.ok === false) return false;
    const meta = members.response_metadata;
    const cursor = record(meta) ? meta.next_cursor : '';
    if (typeof cursor === 'string' && cursor.trim() !== '') return false;
    const ids = members.members;
    if (!Array.isArray(ids) || ids.length !== 2 || !ids.every(isSlackAuthorId) || ids[0] === ids[1] || !ids.includes(ownerId)) return false;
    const other = ids.find(id => id !== ownerId);
    const auth = await call('auth.test');
    if (auth.ok === false) return false;
    if ('team_id' in auth && (!isSlackTeamId(auth.team_id) || auth.team_id !== ref.teamId)) return false;
    if ((auth.user_id !== undefined && !isSlackUserId(auth.user_id)) ||
        (auth.bot_id !== undefined && !isSlackBotId(auth.bot_id))) return false;
    return (isSlackUserId(auth.user_id) && other === auth.user_id) ||
      (isSlackBotId(auth.bot_id) && other === auth.bot_id);
  } catch {
    return false;
  }
}

export function liveOwnerTransports(settings: OwnerThreadSettings, _runsDir: string, deps: LiveTransportDeps = {}): Partial<Record<OwnerChannel, OwnerChannelTransport>> {
  return {
    desktop: {
      async deliver(input) {
        return input.ownerId === settings.owners.desktop ? { status: 'sent', reason: 'sent' } : refused();
      },
    },
    telegram: {
      async deliver(input) {
        const fixed = loadOwnerThreadSettings(fixedOwnerConfigDir());
        if (fixed.secretHandles.telegram !== OWNER_SECRET_HANDLES.telegram || input.ownerId !== fixed.owners.telegram) return refused();
        const { sendTelegramMessage, telegramReplyMessageId } = await import('../integrations/telegram.js');
        const cfg = loadConfigAt(fixedOwnerConfigDir());
        const chatId = cfg.comms?.telegram?.chatId;
        if (!chatId || input.ownerId !== `telegram:${chatId}`) return refused();
        // The stored channel ref is the inbound message id; a reply threads
        // under it like every other Telegram send, and a missing or foreign
        // ref shape still sends unthreaded rather than failing the reply.
        const replyToMessageId = telegramReplyMessageId(input.channelRef);
        const send = deps.telegramSend ?? sendTelegramMessage;
        const result = await send(input.text, replyToMessageId ? { replyToMessageId } : undefined, cfg);
        return result.ok ? { status: 'sent', reason: 'sent' } : refused();
      },
    },
    email: {
      async deliver(input) {
        const address = await resolveLiveEmailRecipient(input.ownerId);
        if (!address) return refused();
        const send = deps.sendMail ?? (async message => {
          const { macMailTransport } = await import('./email-outbox.js');
          return macMailTransport()(message);
        });
        const result = await send({ to: address, subject: 'Leader', body: input.text });
        return result.ok ? { status: 'sent', reason: 'sent' } : refused();
      },
    },
    imessage: {
      async deliver(input) {
        const handle = resolveLiveIMessageHandle();
        const fixed = loadOwnerThreadSettings(fixedOwnerConfigDir());
        if (!handle || input.ownerId !== handle || fixed.imessageBridge !== 'loopback' || process.platform !== 'darwin') return refused();
        const { sendIMessageOutbox } = await import('./imessage-outbox.js');
        const cfg = loadConfigAt(fixedOwnerConfigDir());
        const result = await sendIMessageOutbox(input.text, cfg, handle);
        return result.ok ? { status: 'sent', reason: 'sent' } : refused();
      },
    },
    slack: {
      async deliver(input) {
        const owner = resolveLiveSlackOwnerId();
        const fixed = loadOwnerThreadSettings(fixedOwnerConfigDir());
        if (!owner || input.ownerId !== owner || fixed.secretHandles.slack !== OWNER_SECRET_HANDLES.slack || !input.channelRef) return refused();
        const ownerHome = { configDir: fixedOwnerConfigDir() };
        const { readSlackDeliveryPolicy, configuredSlackCall, deliverSlackLeaderMessage } = await import('../agents/slack-leader.js');
        const policy = readSlackDeliveryPolicy(ownerHome);
        const call = deps.slackCall ?? (policy ? configuredSlackCall(policy.config) : undefined);
        if (!call || !(await proveOwnerDirectMessage(call, input.channelRef, owner))) return refused();
        const { CHANNEL_BUS_TTL_MS } = await import('../fleet/channel-bus-publish.js');
        const result = await deliverSlackLeaderMessage({ channel: 'slack', id: owner }, {
          id: `own-${input.idempotencyKey}`.slice(0, 120),
          from: 'leader', to: 'mason', priority: 'P0', ttl: CHANNEL_BUS_TTL_MS,
          body: { kind: 'leader-reply', text: input.text },
          channel: 'slack', channel_ref: input.channelRef,
          sender: { agent_id: 'leader', vendor: 'phantom', human: false, team: true },
          external: false, origin_bridge: 'leader-network',
        }, { ...ownerHome, ...(deps.slackCall ? { call: deps.slackCall } : {}) });
        return result.status === 'sent' ? { status: 'sent', reason: 'sent' } : refused();
      },
    },
  };
}
