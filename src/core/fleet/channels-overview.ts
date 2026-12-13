/**
 * `phm channels` (no verb) — one row per messaging channel the owner can reach
 * the Leader on: is it connected, when did it last carry a message each way,
 * how busy was it in the last 24 h, how many sends are still queued outbound,
 * how many senders are verified, and the one plain next step when it is not
 * connected.
 *
 * No second registry: the channel list is RECEIVER_CHANNELS (channel-envelope),
 * the inbox channels' setup state is `buildChannelsStatus` (channels.ts), and
 * Slack/iMessage state is `readChannelHealth` (channel-health.ts). This module
 * only joins those reads.
 *
 * Every fact enters through a `ChannelsReader`, so `buildChannelsOverview` is
 * pure and tests feed fixtures. Raw addresses (chat ids, phone handles, email
 * senders, Slack team ids) are masked here with the existing `maskHandle`
 * redactor, and free text has home paths and emails redacted: no full token,
 * number or address leaves this module. A source that cannot be read reports
 * 'unknown', never a guessed zero.
 */
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { AshlrConfig } from '../types.js';
import { loadConfigReadOnlyStrict } from '../config.js';
import { readEmailDropConfig } from '../comms/email-drop-config.js';
import { imessageAllowlist } from '../integrations/imessage.js';
import { buildSlackBridgeStatus } from '../agents/slack-status.js';
import { readSlackSendReceipts } from '../agents/slack-send-receipts.js';
import { redactEmails, redactHomePaths } from '../util/scrub.js';
import { createRemoteDeviceStore } from '../web/remote-device-store.js';
import { RECEIVER_CHANNELS, type ReceiverChannel } from './channel-envelope.js';
import {
  CHANNELS_OVERVIEW_SCHEMA,
  CHANNELS_OVERVIEW_VERSION,
  type ChannelOverviewRow,
  type ChannelOverviewState,
  type ChannelsOverview,
  type Unknowable,
} from './channels-schema.js';
import {
  defaultChannelSources,
  readChannelHealth,
  type ChannelHealthReport,
  type ChannelName,
  type ChannelSource,
} from './channel-health.js';
import { buildChannelsStatus, channelCell, channelKindForSource, emailPairedCount, type ChannelsStatus } from './channels.js';
import { readInboxEntries } from './mason-inbox.js';
import { maskHandle } from './teammate-status.js';
import { isDeliveryReceiptChannel, readLatestDeliveredAtDetailed } from '../leader/delivery-receipts.js';

export * from './channels-schema.js';

const DAY_MS = 24 * 60 * 60 * 1000;

/** Everything the overview needs, read once. Raw values: redaction happens in the builder. */
export interface ChannelFacts {
  now: Date;
  /** `phm channels status` rows (email, telegram, mobile, desktop, page, cli). */
  status: ChannelsStatus;
  /** Inbox rows (`at`, `source`) used for 24 h counts, newest-first as
   * `readInboxEntries` returns — the last row is the oldest entry the
   * bounded tail retained; null when the inbox could not be read. */
  inbox: { at: string; source: string }[] | null;
  /** Present (true) only when MASON-INBOX.md exceeded the bounded tail read
   * and older entries were never observed — the same `tailTruncated` signal
   * the status's `inboxTailTruncated` reports for `received`. Inbox-derived
   * `messages24h` counts are then proven floors unless the oldest retained
   * row already predates the whole 24 h window. */
  inboxTailTruncated?: true;
  /** Slack/iMessage health; null when the read itself failed. */
  health: ChannelHealthReport | null;
  /** Slack/iMessage inbound and reply times (ISO); 'unknown' when the receipt store was unreadable. */
  relay: Record<ChannelName, { inbound: Unknowable<string[]>; replies: Unknowable<string[]>;
    /** True when the channel's bounded inbound projection reported omitted observations — the retained `inbound` times are then a floor, so a `messages24h` count that cannot reach back past the window start is itself only a floor. Absent when the source reported complete coverage or never ran the evidence read. */
    inboundOmitted?: boolean }>;
  /**
   * Newest confirmed owner-thread delivery per channel (ISO `at`), folded
   * from `<runsDir>/leader/delivery-receipts.jsonl` — the per-channel
   * delivery receipts `phm comms thread` joins. A channel absent here has
   * no proven outbound on that journal; mobile, page and cli have no
   * owner-channel receipts at all. Never a fabricated time.
   */
  outboundAt?: Partial<Record<ReceiverChannel, string>>;
  /** Present (true) only when the bounded delivery-receipts tail read behind
   * `outboundAt` was truncated or held damaged rows — a channel the fold
   * does not name may still have a newer proven outbound the read never
   * saw, so `lastOutboundAt` is the newest proven send, not a verified
   * latest. Absent means the receipt coverage was complete (or the read
   * never ran — test fixtures). */
  outboundReceiptsPartial?: true;
  /**
   * Slack outbound sends still unconfirmed — send-store `attempted` receipts,
   * folded from the same `readSlackSendReceipts` read `phm channels slack
   * status` counts as `uncertainSends` and the unified inbox `slack-sends`
   * source itemizes, so the three surfaces can never disagree. 'unknown'
   * when the store read degraded or could not run: skipped or structurally
   * damaged rows leave coverage unproven, and a floor never passes as the
   * count. Absent when the reader did not measure it (test fixtures) — the
   * row then stays 'unknown'.
   */
  slackPendingOutbound?: Unknowable<number>;
  verified: { email: Unknowable<number>; mobile: Unknowable<number>; slack: Unknowable<number>; imessage: Unknowable<number> };
  emailConfig: 'ok' | 'missing' | 'invalid';
  /**
   * True when ~/.ashlr/config.json exists but could not be read. Facts derived
   * from it (Telegram's setup state, the iMessage sender allowlist) then report
   * 'unknown' — the config's contents are unprovable, never a guessed default.
   */
  configUnreadable?: boolean;
  /** Raw addresses; the builder masks every one. */
  addresses: Partial<Record<ReceiverChannel, string[]>>;
}

export type ChannelsReader = () => Promise<ChannelFacts>;

const LABELS: Record<ReceiverChannel, string> = {
  email: 'Email', telegram: 'Telegram', imessage: 'iMessage', mobile: 'Mobile',
  desktop: 'Desktop app', page: 'Phantom page', cli: 'Terminal', slack: 'Slack',
};

const STATE_ORDER: Record<ChannelOverviewState, number> = { failing: 0, unknown: 1, 'not-set-up': 2, connected: 3 };

/** Inbox `at` is the local wall clock "YYYY-MM-DD HH:MM"; anything else is tried as ISO. */
export function parseInboxAt(at: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})$/.exec(at.trim());
  if (m) return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5])).getTime();
  return Date.parse(at);
}

function newest(times: Unknowable<string[]>): Unknowable<string | null> {
  if (times === 'unknown') return 'unknown';
  let best = Number.NEGATIVE_INFINITY;
  for (const t of times) { const ms = Date.parse(t); if (Number.isFinite(ms) && ms > best) best = ms; }
  return Number.isFinite(best) ? new Date(best).toISOString() : null;
}

/**
 * ISO `at` of the newest proven owner-thread delivery on a channel,
 * normalized; null when the facts carry none or an unparseable value —
 * the receipt journal proves a send landed, nothing more.
 */
function provenOutboundAt(facts: ChannelFacts, channel: ReceiverChannel): string | null {
  const raw = facts.outboundAt?.[channel];
  if (typeof raw !== 'string') return null;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/**
 * The channel's last outbound across every receipt source: the dedicated
 * reply store's verdict ('unknown' | ISO | null) overlaid with the
 * owner-thread delivery receipts, which record sends the dedicated store
 * cannot see — a different transport path, a missing store, or iMessage's
 * last-send record that only remembers the newest attempt. A proven
 * receipt fills an unknown or empty verdict and wins only when it is
 * newer; it never overturns a newer dedicated-store time, and an
 * unverifiable channel stays 'unknown', never a guessed time.
 */
function lastOutboundAcross(facts: ChannelFacts, channel: ReceiverChannel, dedicated: Unknowable<string | null>): Unknowable<string | null> {
  const receipt = provenOutboundAt(facts, channel);
  if (dedicated === 'unknown') return receipt ?? 'unknown';
  if (dedicated === null) return receipt;
  return receipt !== null && Date.parse(receipt) > Date.parse(dedicated) ? receipt : dedicated;
}

/**
 * Queued outbound on the channel's `phm channels status` ledger — the same
 * `ChannelsStatus` read this overview already folds in for `received` and
 * `lastSeenAt`, so the count costs no extra IO. 'unknown' when the ledger
 * has no row for the channel or when the row's own pending read could not
 * prove a count; never a guessed 0. Slack is a relay channel outside
 * INBOUND_CHANNELS: its unconfirmed send attempts live on the transport
 * send store instead, which the reader folds into `slackPendingOutbound`.
 */
function pendingOutboundOf(facts: ChannelFacts, channel: ReceiverChannel): Unknowable<number> {
  if (channel === 'slack') return facts.slackPendingOutbound ?? 'unknown';
  return facts.status.channels.find((r) => r.kind === channel)?.pendingOutbound ?? 'unknown';
}

function within24h(times: Unknowable<string[]>, nowMs: number, parse: (t: string) => number = Date.parse): Unknowable<number> {
  if (times === 'unknown') return 'unknown';
  return times.filter((t) => { const ms = parse(t); return Number.isFinite(ms) && ms <= nowMs && nowMs - ms < DAY_MS; }).length;
}

/**
 * Whether the observed inbox window provably covers the whole 24 h count
 * window despite the bounded tail being truncated. Entries are
 * append-ordered, so the last retained row's `at` bounds every unobserved
 * older entry: once it already predates the window, no cut entry can land
 * inside it and the count is exact. An absent or unparseable boundary
 * proves nothing — the count stays a floor.
 */
function inbox24hWindowCovered(inbox: readonly { at: string }[], nowMs: number): boolean {
  const oldest = inbox[inbox.length - 1];
  if (oldest === undefined) return false;
  const ms = parseInboxAt(oldest.at);
  return Number.isFinite(ms) && ms <= nowMs - DAY_MS;
}

/**
 * Whether the retained slack/iMessage inbound times provably cover the whole
 * 24 h count window despite the bounded projection reporting omitted rows.
 * The health reads keep the newest contiguous slice, so the oldest retained
 * observation bounds every dropped older row: once it already predates the
 * window, no omitted row can land inside it and the count is exact. An
 * absent or unparseable boundary proves nothing — the count stays a floor.
 */
function relay24hWindowCovered(inbound: readonly string[], nowMs: number): boolean {
  let oldest = Number.POSITIVE_INFINITY;
  for (const t of inbound) { const ms = Date.parse(t); if (Number.isFinite(ms) && ms < oldest) oldest = ms; }
  return Number.isFinite(oldest) && oldest <= nowMs - DAY_MS;
}

/**
 * Whether a slack/iMessage `messages24h` count is only a proven floor: the
 * channel's bounded inbound projection reported omitted observations and the
 * retained times cannot reach back past the window start, so dropped rows
 * could still hold in-window events. An 'unknown' inbound read already
 * reports unknown and needs no floor marker.
 */
function relay24hIsFloor(inbound: Unknowable<string[]>, omitted: boolean | undefined, nowMs: number): boolean {
  return omitted === true && inbound !== 'unknown' && !relay24hWindowCovered(inbound, nowMs);
}

function maskAddress(values: string[] | undefined): string | null {
  const list = (values ?? []).map((v) => v.trim()).filter(Boolean);
  if (list.length === 0) return null;
  return list.length === 1 ? maskHandle(list[0]!) : `${maskHandle(list[0]!)} +${list.length - 1}`;
}

/**
 * Reasons and next steps are fixed strings from the status/health readers
 * that may quote a config path or an address, never a secret value (those
 * readers check presence only). Redact both; a secret-shape scrub here would
 * mangle the plain words ("token in TELEGRAM_BOT_TOKEN").
 */
function plain(text: string | null | undefined): string | null {
  return text ? redactEmails(redactHomePaths(text)) : null;
}

const RELAY_NEXT: Record<ChannelName, { setUp: string; down: string; waiting: string }> = {
  slack: {
    setUp: 'run `phm channels slack status` — it names the missing Slack piece',
    down: 'start the bridge: `phm channels slack run --seconds 300`',
    waiting: 'a Slack message is waiting for a reply — `phm channels slack status`',
  },
  imessage: {
    setUp: 'run `phm imessage doctor`, then set comms.imessageHandle in ~/.ashlr/config.json',
    down: 'run `phm imessage poll --apply` to take waiting texts',
    waiting: 'a text is waiting for a reply — `phm fleet channel-health`',
  },
};

function relayRow(channel: ChannelName, facts: ChannelFacts, nowMs: number): ChannelOverviewRow {
  const relay = facts.relay[channel];
  const health = facts.health?.channels.find((c) => c.channel === channel);
  let state: ChannelOverviewState;
  let reason: string | null = null;
  let next: string | null = null;
  if (!health) {
    state = 'unknown';
    reason = `${LABELS[channel]} health could not be read`;
    next = 'run `phm fleet channel-health` for the detail';
  } else if (health.state === 'LIVE') {
    state = 'connected';
  } else if (health.state === 'BLOCKED' && !health.configured) {
    state = 'not-set-up';
    next = RELAY_NEXT[channel].setUp;
  } else if (health.state === 'BLOCKED' || health.state === 'DEGRADED') {
    state = 'failing';
    reason = health.missing[0] ?? (health.state === 'DEGRADED' ? `${channel} reply overdue` : `${channel} blocked`);
    next = health.processAlive === false ? RELAY_NEXT[channel].down : RELAY_NEXT[channel].waiting;
  } else {
    state = 'unknown';
    reason = health.missing[0] ?? `${channel} state could not be verified`;
    next = 'run `phm fleet channel-health` for the detail';
  }
  return {
    channel, label: LABELS[channel], state, reason: plain(reason),
    lastInboundAt: newest(relay.inbound),
    lastOutboundAt: lastOutboundAcross(facts, channel, newest(relay.replies)),
    messages24h: within24h(relay.inbound, nowMs),
    pendingOutbound: pendingOutboundOf(facts, channel),
    ...(relay24hIsFloor(relay.inbound, relay.inboundOmitted, nowMs) ? { messages24hFloor: true as const } : {}),
    verifiedSenders: facts.verified[channel],
    address: maskAddress(facts.addresses[channel]),
    next: plain(next),
    // Slack and iMessage are both inside the receipts vocabulary, so a
    // partial tail qualifies their last-out exactly like the other
    // receipt-capable rows below.
    ...(facts.outboundReceiptsPartial === true && isDeliveryReceiptChannel(channel)
      ? { lastOutboundReceiptsPartial: true as const } : {}),
  };
}

/** Pure: facts in, redacted overview out. */
export function buildChannelsOverview(facts: ChannelFacts): ChannelsOverview {
  const nowMs = facts.now.getTime();
  const inboxBy = new Map<ReceiverChannel, string[]>();
  for (const entry of facts.inbox ?? []) {
    const kind = channelKindForSource(entry.source);
    if (kind === 'other') continue;
    const list = inboxBy.get(kind) ?? [];
    list.push(entry.at);
    inboxBy.set(kind, list);
  }
  // A tail-truncated inbox read leaves older entries unobserved; the 24 h
  // counts are exact only when the retained window still reaches back past
  // the whole day — otherwise each is a proven floor, marked per row.
  const inbox24hFloor = facts.inbox !== null && facts.inboxTailTruncated === true && !inbox24hWindowCovered(facts.inbox, nowMs);

  const rows: ChannelOverviewRow[] = [];
  for (const channel of RECEIVER_CHANNELS) {
    if (channel === 'slack' || channel === 'imessage') {
      rows.push(relayRow(channel, facts, nowMs));
      continue;
    }
    const row = facts.status.channels.find((r) => r.kind === channel);
    if (!row) {
      rows.push({
        channel, label: LABELS[channel], state: 'unknown', reason: 'no status reader for this channel',
        lastInboundAt: 'unknown', lastOutboundAt: 'unknown', messages24h: 'unknown', pendingOutbound: 'unknown',
        verifiedSenders: 'unknown', address: null, next: null,
      });
      continue;
    }
    let state: ChannelOverviewState;
    let reason: string | null = null;
    let nextStep: string | null = null;
    if (row.ready) state = 'connected';
    else if (channel === 'telegram' && facts.configUnreadable === true) {
      // Telegram's configured/ready flags come from the main config; unreadable
      // means we cannot prove it is unset — report unknown, not "not set up".
      state = 'unknown';
      reason = 'the main config could not be read';
      nextStep = 'fix ~/.ashlr/config.json — it is unreadable or not valid JSON';
    }
    else if (channel === 'email' && facts.emailConfig === 'invalid') { state = 'failing'; reason = 'email-drop config is invalid'; }
    else if (channel === 'email' && row.paused === true) { state = 'failing'; reason = 'email-drop polling is paused (enabled:false)'; }
    else if (row.configured) { state = 'failing'; reason = row.credential === 'missing' ? `${LABELS[channel]} credential is missing` : `${LABELS[channel]} is not ready`; }
    else state = 'not-set-up';

    const lastSeenMs = typeof row.lastSeenAt === 'string' && row.lastSeenAt !== 'unknown' ? parseInboxAt(row.lastSeenAt) : NaN;
    const verifiedSenders: Unknowable<number> | null =
      channel === 'email' ? facts.verified.email
        : channel === 'telegram' ? (row.paired === 'unknown' ? 'unknown' : row.paired === true ? 1 : 0)
          : channel === 'mobile' ? facts.verified.mobile
            : null;
    rows.push({
      channel, label: LABELS[channel], state, reason: plain(reason),
      lastInboundAt: row.lastSeenAt === 'unknown' ? 'unknown'
        : row.lastSeenAt === null ? null
          : Number.isFinite(lastSeenMs) ? new Date(lastSeenMs).toISOString() : 'unknown',
      // Desktop, Telegram and Email have no dedicated reply store, but the
      // owner-thread delivery journal proves their outbound sends; mobile,
      // page and cli have no owner-channel receipts, so they stay unknown.
      lastOutboundAt: provenOutboundAt(facts, channel) ?? 'unknown',
      messages24h: facts.inbox === null ? 'unknown' : within24h(inboxBy.get(channel) ?? [], nowMs, parseInboxAt),
      pendingOutbound: row.pendingOutbound,
      ...(inbox24hFloor ? { messages24hFloor: true as const } : {}),
      // Only channels inside the receipts vocabulary can have an outbound
      // the bounded tail failed to observe — mobile, page and cli have no
      // owner-channel receipts, so the flag would claim a gap that cannot
      // exist for them.
      ...(facts.outboundReceiptsPartial === true && isDeliveryReceiptChannel(channel)
        ? { lastOutboundReceiptsPartial: true as const } : {}),
      verifiedSenders,
      address: maskAddress(facts.addresses[channel]),
      next: state === 'connected' ? null : plain(nextStep ?? row.next ?? null),
    });
  }

  rows.sort((a, b) => STATE_ORDER[a.state] - STATE_ORDER[b.state]
    || RECEIVER_CHANNELS.indexOf(a.channel) - RECEIVER_CHANNELS.indexOf(b.channel));
  const counts: Record<ChannelOverviewState, number> = { connected: 0, 'not-set-up': 0, failing: 0, unknown: 0 };
  for (const row of rows) counts[row.state]++;
  return {
    schema: CHANNELS_OVERVIEW_SCHEMA,
    version: CHANNELS_OVERVIEW_VERSION,
    at: facts.now.toISOString(),
    counts,
    channels: rows,
  };
}

// ---------------------------------------------------------------------------
// Default reader — real files, read-only. Never sends, never reads a secret value.
// ---------------------------------------------------------------------------

export interface DefaultChannelsReaderOptions {
  cfg?: AshlrConfig;
  homeDir?: string;
  runsDir?: string;
  env?: NodeJS.ProcessEnv;
  now?: () => Date;
  /** Slack/iMessage sources (tests); defaults to channel-health's own. */
  sources?: Record<ChannelName, ChannelSource>;
  /** Active paired phone devices (tests); defaults to the remote-device registry. */
  mobileDevices?: () => number;
}

async function settle<T>(fn: () => T | Promise<T>): Promise<Unknowable<T>> {
  try { return await fn(); } catch { return 'unknown'; }
}

export function createDefaultChannelsReader(opts: DefaultChannelsReaderOptions = {}): ChannelsReader {
  return async () => {
    const now = (opts.now ?? (() => new Date()))();
    const homeDir = opts.homeDir ?? homedir();
    const runsDir = opts.runsDir ?? join(homeDir, '.ashlr-runs');
    let cfg: AshlrConfig;
    let configUnreadable = false;
    if (opts.cfg !== undefined) {
      cfg = opts.cfg;
    } else {
      // Strict: an existing-but-broken config must not silently read as
      // "nothing configured" — config-derived facts report unknown instead.
      try { cfg = loadConfigReadOnlyStrict(); } catch { cfg = {} as AshlrConfig; configUnreadable = true; }
    }

    const inboxRead = await readInboxEntries({ runsDir, limit: Number.MAX_SAFE_INTEGER });
    const status = await buildChannelsStatus({ cfg, homeDir, runsDir, ...(opts.env ? { env: opts.env } : {}), now: () => now, inbox: inboxRead });
    const emailDrop = await readEmailDropConfig(runsDir);

    // Wrap the health sources so the inbound/reply times health reads anyway
    // also feed the 24 h counts — one read per store.
    const base = opts.sources ?? defaultChannelSources(runsDir);
    type Seen = { inbound?: Unknowable<string[]>; replies?: Unknowable<string[]>; inboundOmitted?: boolean };
    const seen: Record<ChannelName, Seen> = { slack: {}, imessage: {} };
    const wrapped = {} as Record<ChannelName, ChannelSource>;
    for (const name of ['slack', 'imessage'] as const) {
      const src = base[name];
      const mark = seen[name];
      const record = async (key: 'inbound' | 'replies', read: () => string[] | Promise<string[]>): Promise<string[]> => {
        try { const v = await read(); mark[key] = v; return v; } catch (e) { mark[key] = 'unknown'; throw e; }
      };
      const inboundEvidence = src.inboundEvidence?.bind(src);
      wrapped[name] = {
        ...src,
        inbound: () => record('inbound', () => src.inbound()),
        replies: () => record('replies', () => src.replies()),
        ...(inboundEvidence ? {
          inboundEvidence: async () => {
            try {
              const ev = await inboundEvidence();
              mark.inbound = ev.store === 'ok' ? ev.rows.map((r) => r.at) : 'unknown';
              // A bounded projection that reports omitted rows leaves the
              // retained inbound times a floor; carry the signal so the 24 h
              // count can be marked a floor instead of read as complete.
              mark.inboundOmitted = ev.projectionOmitted === true;
              return ev;
            } catch (e) { mark.inbound = 'unknown'; throw e; }
          },
        } : {}),
      };
    }
    let health: ChannelHealthReport | null;
    try { health = await readChannelHealth({ now: () => now, sources: wrapped, runsDir }); } catch { health = null; }
    // Health stops early for an unconfigured or stopped bridge; read what it skipped.
    const relay = {} as ChannelFacts['relay'];
    for (const name of ['slack', 'imessage'] as const) {
      const src = wrapped[name];
      if (seen[name].inbound === undefined) await settle(() => (src.inboundEvidence ? src.inboundEvidence() : src.inbound()));
      if (seen[name].replies === undefined) await settle(() => src.replies());
      relay[name] = {
        inbound: seen[name].inbound ?? 'unknown',
        replies: seen[name].replies ?? 'unknown',
        ...(seen[name].inboundOmitted === true ? { inboundOmitted: true as const } : {}),
      };
    }

    const slackStatus = await settle(() => buildSlackBridgeStatus({ runsDir }));
    // The send store `phm channels slack status` counts `uncertainSends`
    // from — the same bounded read, so this row's pendingOutbound can never
    // disagree with it. A degraded read (skipped or damaged rows) proves no
    // count: 'unknown', never a floor passed off as the total.
    const slackSends = await settle(() => readSlackSendReceipts({}));
    const slackPendingOutbound: Unknowable<number> = slackSends === 'unknown' || slackSends.state === 'degraded'
      ? 'unknown'
      : slackSends.receipts.filter((r) => r.state === 'attempted').length;
    const imessageHandle = typeof cfg.comms?.imessageHandle === 'string' ? cfg.comms.imessageHandle : '';
    const telegramChat = typeof cfg.comms?.telegram?.chatId === 'string' ? cfg.comms.telegram.chatId : '';
    // The detailed read carries the tail coverage: a truncated or damaged
    // window means a channel absent from `latest` is unproven, so the
    // overview flags receipt-capable rows rather than passing the fold
    // off as the whole journal.
    const delivered = readLatestDeliveredAtDetailed(runsDir);
    return {
      now,
      status,
      inbox: inboxRead.sourceState === 'degraded' ? null : inboxRead.entries.map((e) => ({ at: e.at, source: e.source })),
      ...(inboxRead.tailTruncated === true ? { inboxTailTruncated: true as const } : {}),
      health,
      relay,
      outboundAt: delivered.latest,
      ...(delivered.truncated || delivered.skipped > 0 ? { outboundReceiptsPartial: true as const } : {}),
      slackPendingOutbound,
      verified: {
        email: await settle(() => emailPairedCount(runsDir)),
        mobile: await settle(opts.mobileDevices ?? (() => createRemoteDeviceStore().list().filter((d) => d.revokedAt === null).length)),
        slack: slackStatus === 'unknown' ? 'unknown' : slackStatus.teamIdentities.slack,
        imessage: configUnreadable ? 'unknown' : imessageAllowlist(cfg).length,
      },
      emailConfig: emailDrop.state,
      configUnreadable,
      addresses: {
        ...(telegramChat ? { telegram: [telegramChat] } : {}),
        ...(emailDrop.config?.from.length ? { email: emailDrop.config.from } : {}),
        ...(imessageHandle ? { imessage: [imessageHandle] } : {}),
        ...(slackStatus !== 'unknown' && slackStatus.bridge?.teamId ? { slack: [slackStatus.bridge.teamId] } : {}),
      },
    };
  };
}

export async function readChannelsOverview(reader: ChannelsReader = createDefaultChannelsReader()): Promise<ChannelsOverview> {
  return buildChannelsOverview(await reader());
}

// ---------------------------------------------------------------------------
// Human rendering — the one line set `phm channels` and
// `ashlr fleet channels-overview` both print, so the spellings can never
// disagree.
// ---------------------------------------------------------------------------

const OVERVIEW_STATE_WORDS: Record<ChannelOverviewState, string> = {
  connected: 'connected', 'not-set-up': 'not set up', failing: 'failing', unknown: 'unknown',
};

/** Relative "last seen" cell: never / unknown / just now / Nm/Nh/Nd ago. */
function overviewWhen(value: string | null | 'unknown', now: number): string {
  if (value === null) return 'never';
  if (value === 'unknown') return 'unknown';
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return 'unknown';
  const mins = Math.max(0, Math.round((now - ms) / 60_000));
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.round(mins / 60);
  return hours < 48 ? `${hours}h ago` : `${Math.round(hours / 24)}d ago`;
}

/**
 * The overview's human lines — the exact table `phm channels` prints and
 * `ashlr fleet channels-overview` prints through this one renderer, so the
 * spellings can never disagree: the builder's own order (failing first),
 * plain state words, masked addresses and relative times, a `≥` floor mark
 * on any proven-floor 24 h count, each failing row's reason and each
 * non-connected row's next step, and the partial-receipts note when any
 * row's last-out rests on a bounded tail.
 */
export function channelsOverviewLines(overview: ChannelsOverview): string[] {
  const now = Date.parse(overview.at);
  const head = ['channel', 'state', 'last in', 'last out', '24h', 'pending', 'verified', 'address'];
  const body = overview.channels.map((row) => [
    row.label,
    row.state === 'unknown' && row.reason ? `unknown: ${row.reason}` : OVERVIEW_STATE_WORDS[row.state],
    overviewWhen(row.lastInboundAt, now),
    overviewWhen(row.lastOutboundAt, now),
    // A floor count reads "≥n" — never a complete total passed off as fact.
    row.messages24hFloor === true && typeof row.messages24h === 'number' ? `≥${row.messages24h}` : channelCell(row.messages24h),
    channelCell(row.pendingOutbound),
    row.verifiedSenders === null ? '-' : channelCell(row.verifiedSenders),
    row.address ?? '-',
  ]);
  const widths = head.map((h, i) => Math.max(h.length, ...body.map((r) => r[i]!.length)));
  const line = (cols: string[]): string => cols.map((c, i) => c.padEnd(widths[i]!)).join('  ').trimEnd();
  const lines = [line(head)];
  for (const cols of body) lines.push(line(cols));
  for (const row of overview.channels) {
    if (row.state === 'failing' && row.reason) lines.push(`  ${row.label}: ${row.reason}`);
    if (row.next) lines.push(`  ${row.label} next: ${row.next}`);
  }
  if (overview.channels.some((row) => row.lastOutboundReceiptsPartial === true)) {
    lines.push('  note: delivery-receipts tail partial — last-out may understate the newest proven send');
  }
  return lines;
}
