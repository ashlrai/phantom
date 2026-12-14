/**
 * `phm channels` overview (phantom.channels.v1): fixture facts through the
 * pure builder, the CLI over an injected reader, and the default reader on an
 * empty temp home. No real home, no network, no real bridge.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  buildChannelsOverview,
  CHANNELS_OVERVIEW_SCHEMA,
  createDefaultChannelsReader,
  parseInboxAt,
  type ChannelFacts,
  type ChannelOverviewRow,
} from '../src/core/fleet/channels-overview.js';
import type { ChannelHealth, ChannelSource } from '../src/core/fleet/channel-health.js';
import type { ChannelStatusRow, ChannelsStatus } from '../src/core/fleet/channels.js';
import { ashlrHome } from '../src/core/cloud/store.js';
import { cmdChannels, cmdChannelsOverview } from '../src/cli/channels.js';

const NOW = new Date('2026-11-17T18:00:00.000Z');
const hoursAgo = (h: number): string => new Date(NOW.getTime() - h * 3_600_000).toISOString();
const ET_STAMP = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hour12: false,
});
/** Inbox `at` is the America/New_York wall clock "YYYY-MM-DD HH:MM" mason-inbox's localTimestamp writes — stamp fixtures in Eastern time so the suite exercises the real convention on any host zone. */
const inboxAt = (h: number): string => {
  const d = new Date(NOW.getTime() - h * 3_600_000);
  const p = (type: Intl.DateTimeFormatPartTypes) => ET_STAMP.formatToParts(d).find((x) => x.type === type)?.value ?? '';
  return `${p('year')}-${p('month')}-${p('day')} ${p('hour')}:${p('minute')}`;
};

function statusRow(kind: ChannelStatusRow['kind'], patch: Partial<ChannelStatusRow> = {}): ChannelStatusRow {
  return {
    kind, configured: true, credential: 'none-needed', paired: null, received: 0, lastSeenAt: null,
    pendingOutbound: 0, ready: true, ...patch,
  };
}

function health(channel: 'slack' | 'imessage', patch: Partial<ChannelHealth> = {}): ChannelHealth {
  return {
    channel, configured: true, processAlive: true, runtimeHost: 'host', lastInboundAt: null, lastReplyAt: null,
    unansweredCount: 0, proof: { requestCoverage: 'idle', futureDatedCount: 0 }, state: 'LIVE', missing: [],
    asOf: NOW.toISOString(), ...patch,
  };
}

/** Every channel connected, with traffic and raw addresses the builder must mask. */
function connectedFacts(): ChannelFacts {
  const status: ChannelsStatus = {
    v: 1, at: NOW.toISOString(), inbox: 'healthy',
    channels: [
      statusRow('email', { credential: 'file', paired: true, lastSeenAt: inboxAt(2), pendingOutbound: 1 }),
      statusRow('telegram', { credential: 'environment', paired: true, lastSeenAt: inboxAt(1), pendingOutbound: 3 }),
      statusRow('imessage', { pendingOutbound: 2 }),
      statusRow('mobile'), statusRow('desktop', { lastSeenAt: inboxAt(30) }), statusRow('page'), statusRow('cli'),
    ],
  };
  return {
    now: NOW,
    status,
    inbox: [
      { at: inboxAt(1), source: 'telegram' },
      { at: inboxAt(3), source: 'telegram' },
      { at: inboxAt(2), source: 'email' },
      { at: inboxAt(30), source: 'Phantom desktop' }, // outside 24 h
    ],
    health: { schemaVersion: 1, asOf: NOW.toISOString(), channels: [health('slack'), health('imessage')] },
    relay: {
      slack: { inbound: [hoursAgo(5), hoursAgo(1), hoursAgo(26)], replies: [hoursAgo(0.5)] },
      imessage: { inbound: [hoursAgo(4)], replies: [hoursAgo(3)] },
    },
    verified: { email: 2, mobile: 1, slack: 3, imessage: 1 },
    emailConfig: 'ok',
    addresses: {
      telegram: ['123456789'],
      email: ['mason@example.com', 'ops@example.com'],
      imessage: ['+15551234567'],
      slack: ['T0123ABCD'],
    },
  };
}

const byChannel = (rows: ChannelOverviewRow[]) => Object.fromEntries(rows.map((r) => [r.channel, r]));

describe('buildChannelsOverview', () => {
  it('all connected: one row per registry channel with times, 24 h counts and verified senders', () => {
    const view = buildChannelsOverview(connectedFacts());
    expect(view.schema).toBe(CHANNELS_OVERVIEW_SCHEMA);
    expect(view.version).toBe(1);
    expect(view.at).toBe(NOW.toISOString());
    expect(view.counts).toEqual({ connected: 8, 'not-set-up': 0, failing: 0, unknown: 0 });
    // Registry order (RECEIVER_CHANNELS) when every state ties.
    expect(view.channels.map((r) => r.channel)).toEqual(['email', 'telegram', 'imessage', 'mobile', 'desktop', 'page', 'cli', 'slack']);
    const by = byChannel(view.channels);
    expect(by['telegram']).toMatchObject({ state: 'connected', reason: null, next: null, messages24h: 2, verifiedSenders: 1, lastOutboundAt: 'unknown', pendingOutbound: 3 });
    expect(by['telegram']!.lastInboundAt).toBe(new Date(parseInboxAt(inboxAt(1))).toISOString());
    expect(by['email']).toMatchObject({ messages24h: 1, verifiedSenders: 2, pendingOutbound: 1 });
    expect(by['desktop']).toMatchObject({ messages24h: 0, verifiedSenders: null, pendingOutbound: 0 });
    expect(by['slack']).toMatchObject({ messages24h: 2, verifiedSenders: 3, lastInboundAt: hoursAgo(1), lastOutboundAt: hoursAgo(0.5), pendingOutbound: 'unknown' });
    expect(by['imessage']).toMatchObject({ messages24h: 1, verifiedSenders: 1, lastOutboundAt: hoursAgo(3), pendingOutbound: 2 });
    expect(by['mobile']).toMatchObject({ verifiedSenders: 1, address: null, pendingOutbound: 0 });
  });

  it('folds queued outbound from the channels-status ledger; unmeasured channels stay unknown', () => {
    const facts = connectedFacts();
    // The ledger's own unreadable pending read propagates — never a guessed 0.
    facts.status.channels[1] = statusRow('telegram', { credential: 'environment', paired: true, pendingOutbound: 'unknown' });
    // A channel the ledger does not cover at all (here: no imessage row) is
    // unknown too — and Slack reads its own send-store fact, absent here.
    facts.status.channels = facts.status.channels.filter((r) => r.kind !== 'imessage');
    const by = byChannel(buildChannelsOverview(facts).channels);
    expect(by['telegram']!.pendingOutbound).toBe('unknown');
    expect(by['imessage']!.pendingOutbound).toBe('unknown');
    expect(by['slack']!.pendingOutbound).toBe('unknown');
    expect(by['email']!.pendingOutbound).toBe(1);
  });

  it('counts Slack send-store attempted receipts as pendingOutbound; an unproven read stays unknown', () => {
    const facts = connectedFacts();
    facts.slackPendingOutbound = 2;
    expect(byChannel(buildChannelsOverview(facts).channels)['slack']!.pendingOutbound).toBe(2);
    // A degraded or unreadable store read proves no count — never a floor.
    facts.slackPendingOutbound = 'unknown';
    expect(byChannel(buildChannelsOverview(facts).channels)['slack']!.pendingOutbound).toBe('unknown');
    // A measured empty store is a proven 0, distinct from never measured.
    facts.slackPendingOutbound = 0;
    expect(byChannel(buildChannelsOverview(facts).channels)['slack']!.pendingOutbound).toBe(0);
    delete facts.slackPendingOutbound;
    expect(byChannel(buildChannelsOverview(facts).channels)['slack']!.pendingOutbound).toBe('unknown');
    expect(by['telegram']).toMatchObject({ state: 'connected', reason: null, next: null, messages24h: 2, verifiedSenders: 1, lastOutboundAt: 'unknown' });
    expect(by['telegram']!.lastInboundAt).toBe(hoursAgo(1));
    expect(by['email']).toMatchObject({ messages24h: 1, verifiedSenders: 2 });
    expect(by['desktop']).toMatchObject({ messages24h: 0, verifiedSenders: null });
    expect(by['slack']).toMatchObject({ messages24h: 2, verifiedSenders: 3, lastInboundAt: hoursAgo(1), lastOutboundAt: hoursAgo(0.5) });
    expect(by['imessage']).toMatchObject({ messages24h: 1, verifiedSenders: 1, lastOutboundAt: hoursAgo(3) });
    expect(by['mobile']).toMatchObject({ verifiedSenders: 1, address: null });
  });

  it('keeps a stable wire shape: the same keys on every row', () => {
    const view = buildChannelsOverview(connectedFacts());
    expect(Object.keys(view).sort()).toEqual(['at', 'channels', 'counts', 'schema', 'version']);
    for (const row of view.channels) {
      expect(Object.keys(row).sort()).toEqual([
        'address', 'channel', 'label', 'lastInboundAt', 'lastOutboundAt', 'messages24h', 'next', 'pendingOutbound', 'reason', 'state', 'verifiedSenders',
      ]);
    }
  });

  it('one failing: it sorts first and says what is wrong and the one next step', () => {
    const facts = connectedFacts();
    facts.health!.channels[0] = health('slack', { state: 'BLOCKED', processAlive: false, missing: ['slack bridge process not running'] });
    const view = buildChannelsOverview(facts);
    expect(view.counts).toMatchObject({ failing: 1, connected: 7 });
    expect(view.channels[0]).toMatchObject({
      channel: 'slack', state: 'failing', reason: 'slack bridge process not running',
      next: 'start the bridge: `phm channels slack run --seconds 300`',
    });
    // Times still come from receipts, even with the process down.
    expect(view.channels[0]!.lastInboundAt).toBe(hoursAgo(1));
  });

  it('a configured channel with no credential is failing, not "not set up"', () => {
    const facts = connectedFacts();
    facts.status.channels[1] = statusRow('telegram', { credential: 'missing', ready: false, paired: false, next: 'put the bot token in TELEGRAM_BOT_TOKEN' });
    const row = byChannel(buildChannelsOverview(facts).channels)['telegram']!;
    expect(row).toMatchObject({ state: 'failing', reason: 'Telegram credential is missing', next: 'put the bot token in TELEGRAM_BOT_TOKEN', verifiedSenders: 0 });
  });

  it('an invalid email-drop config is failing and its path is scrubbed', () => {
    const facts = connectedFacts();
    facts.emailConfig = 'invalid';
    facts.status.channels[0] = statusRow('email', { configured: false, ready: false, next: 'email-drop config is invalid at /Users/someone/.ashlr-runs/queue/email-drop.json' });
    const row = byChannel(buildChannelsOverview(facts).channels)['email']!;
    expect(row.state).toBe('failing');
    expect(row.next).not.toContain('/Users/someone');
  });

  it('a paused email-drop config is failing with the pause as the reason, never connected', () => {
    const facts = connectedFacts();
    facts.status.channels[0] = statusRow('email', {
      credential: 'file', paired: true, ready: false, paused: true,
      next: 'the saved email-drop config sets "enabled": false — polling is paused; set "enabled": true to resume',
    });
    const row = byChannel(buildChannelsOverview(facts).channels)['email']!;
    expect(row).toMatchObject({ state: 'failing', reason: 'email-drop polling is paused (enabled:false)' });
    expect(row.next).toContain('enabled');
  });

  it('none set up: every remote channel says how to start; built-ins stay connected', () => {
    const facts = connectedFacts();
    facts.status.channels = [
      statusRow('email', { configured: false, credential: 'missing', paired: false, ready: false, next: 'phm channels add email <inboxDir> --from <address>' }),
      statusRow('telegram', { configured: false, credential: 'missing', paired: false, ready: false, next: 'phm channels add telegram <chat-id>' }),
      statusRow('mobile', { configured: false, ready: false, next: 'the phone gateway needs ~/.ashlr/verse-remote.json' }),
      statusRow('desktop'), statusRow('page'), statusRow('cli'),
    ];
    facts.health = { schemaVersion: 1, asOf: NOW.toISOString(), channels: [
      health('slack', { configured: false, processAlive: 'unknown', state: 'BLOCKED', missing: ['slack config section not configured'] }),
      health('imessage', { configured: false, processAlive: 'unknown', state: 'BLOCKED', missing: ['imessage comms configuration not configured'] }),
    ] };
    facts.relay = { slack: { inbound: [], replies: [] }, imessage: { inbound: [], replies: [] } };
    facts.inbox = [];
    facts.addresses = {};
    facts.verified = { email: 0, mobile: 0, slack: 0, imessage: 0 };
    const view = buildChannelsOverview(facts);
    expect(view.counts).toEqual({ connected: 3, 'not-set-up': 5, failing: 0, unknown: 0 });
    expect(view.channels.slice(0, 5).map((r) => r.channel)).toEqual(['email', 'telegram', 'imessage', 'mobile', 'slack']);
    for (const row of view.channels.slice(0, 5)) {
      expect(row.state).toBe('not-set-up');
      expect(row.next).toBeTruthy();
      expect(row.lastInboundAt).toBeNull();
      expect(row.messages24h).toBe(0);
    }
    expect(byChannel(view.channels)['imessage']!.next).toContain('phm imessage doctor');
    expect(byChannel(view.channels)['slack']!.next).toContain('phm channels slack status');
  });

  it('never shows a token, number or address in full', () => {
    const view = buildChannelsOverview(connectedFacts());
    const json = JSON.stringify(view);
    for (const raw of ['123456789', 'mason@example.com', 'ops@example.com', '+15551234567', '5551234567', 'T0123ABCD']) {
      expect(json).not.toContain(raw);
    }
    const by = byChannel(view.channels);
    expect(by['telegram']!.address).toBe('*****6789');
    expect(by['imessage']!.address).toBe('********4567');
    expect(by['email']!.address).toBe('*************.com +1');
    expect(by['slack']!.address).toBe('*****ABCD');
  });

  it('shows unknown as unknown: unreadable health, receipts and inbox', () => {
    const facts = connectedFacts();
    facts.health = null;
    facts.inbox = null;
    facts.relay.imessage = { inbound: 'unknown', replies: 'unknown' };
    facts.verified.slack = 'unknown';
    facts.status.channels[1] = statusRow('telegram', { credential: 'environment', paired: true, lastSeenAt: 'unknown' });
    const view = buildChannelsOverview(facts);
    expect(view.counts.unknown).toBe(2);
    expect(view.channels.slice(0, 2).map((r) => r.channel)).toEqual(['imessage', 'slack']);
    const by = byChannel(view.channels);
    expect(by['imessage']).toMatchObject({ state: 'unknown', reason: 'iMessage health could not be read', lastInboundAt: 'unknown', messages24h: 'unknown' });
    expect(by['slack']).toMatchObject({ verifiedSenders: 'unknown' });
    expect(by['telegram']).toMatchObject({ state: 'connected', lastInboundAt: 'unknown', messages24h: 'unknown' });
  });

  it('keeps verified senders unknown when the pairing stores cannot be read', () => {
    const facts = connectedFacts();
    facts.status.channels[0] = statusRow('email', { credential: 'file', paired: 'unknown', lastSeenAt: inboxAt(2) });
    facts.status.channels[1] = statusRow('telegram', { credential: 'environment', paired: 'unknown', lastSeenAt: inboxAt(1) });
    facts.verified.email = 'unknown';
    const by = byChannel(buildChannelsOverview(facts).channels);
    expect(by['email']!.verifiedSenders).toBe('unknown');
    expect(by['telegram']!.verifiedSenders).toBe('unknown');
    // The channels themselves stay connected — only the sender count is unmeasurable.
    expect(by['email']!.state).toBe('connected');
    expect(by['telegram']!.state).toBe('connected');
  });

  it('maps an UNKNOWN health row to unknown with its reason', () => {
    const facts = connectedFacts();
    facts.health!.channels[1] = health('imessage', { state: 'UNKNOWN', processAlive: 'unknown', missing: ['imessage bridge process liveness unverifiable'] });
    const row = byChannel(buildChannelsOverview(facts).channels)['imessage']!;
    expect(row).toMatchObject({ state: 'unknown', reason: 'imessage bridge process liveness unverifiable' });
  });

  it('marks 24 h inbox counts as floors when the truncated tail cannot reach back a day', () => {
    const facts = connectedFacts();
    facts.inboxTailTruncated = true;
    // Every retained entry sits inside 24 h, so unobserved older entries
    // could too — each inbox-derived count is a proven floor.
    facts.inbox = [
      { at: inboxAt(1), source: 'telegram' },
      { at: inboxAt(2), source: 'telegram' },
      { at: inboxAt(3), source: 'email' },
    ];
    const by = byChannel(buildChannelsOverview(facts).channels);
    expect(by['telegram']).toMatchObject({ messages24h: 2, messages24hFloor: true });
    expect(by['email']).toMatchObject({ messages24h: 1, messages24hFloor: true });
    expect(by['desktop']).toMatchObject({ messages24h: 0, messages24hFloor: true });
    // Slack and iMessage count their own relay stores — never floored by the inbox tail.
    expect(by['slack']!.messages24h).toBe(2);
    expect(by['slack']!.messages24hFloor).toBeUndefined();
    expect(by['imessage']!.messages24hFloor).toBeUndefined();
  });

  it('keeps 24 h counts exact when the truncated tail still spans the whole day', () => {
    const facts = connectedFacts();
    facts.inboxTailTruncated = true;
    // The oldest retained row (last, newest-first order) already predates the
    // 24 h window, so no cut entry can land inside it — the count stays exact.
    facts.inbox = [
      { at: inboxAt(1), source: 'telegram' },
      { at: inboxAt(30), source: 'Phantom desktop' },
    ];
    const by = byChannel(buildChannelsOverview(facts).channels);
    expect(by['telegram']).toMatchObject({ messages24h: 1 });
    expect(by['telegram']!.messages24hFloor).toBeUndefined();
    expect(by['desktop']!.messages24hFloor).toBeUndefined();
  });

  it('never marks a floor on an unreadable inbox — unknown stays unknown', () => {
    const facts = connectedFacts();
    facts.inbox = null;
    facts.inboxTailTruncated = true;
    const by = byChannel(buildChannelsOverview(facts).channels);
    expect(by['telegram']).toMatchObject({ messages24h: 'unknown' });
    expect(by['telegram']!.messages24hFloor).toBeUndefined();
  });

  it('marks slack/iMessage 24 h counts as floors when the bounded inbound projection omitted rows the window cannot cover', () => {
    const facts = connectedFacts();
    // Every retained inbound time sits inside 24 h, so observations the
    // bounded projection dropped could too — each count is a proven floor.
    facts.relay.slack.inbound = [hoursAgo(1), hoursAgo(5)];
    facts.relay.slack.inboundOmitted = true;
    facts.relay.imessage.inbound = [hoursAgo(2)];
    facts.relay.imessage.inboundOmitted = true;
    const by = byChannel(buildChannelsOverview(facts).channels);
    expect(by['slack']).toMatchObject({ messages24h: 2, messages24hFloor: true });
    expect(by['imessage']).toMatchObject({ messages24h: 1, messages24hFloor: true });
  });

  it('keeps relay 24 h counts exact when the retained inbound still spans the window or nothing was omitted', () => {
    const facts = connectedFacts();
    // The oldest retained observation already predates the 24 h window, so no
    // dropped row can land inside it — the count stays exact despite omission.
    facts.relay.slack.inbound = [hoursAgo(1), hoursAgo(30)];
    facts.relay.slack.inboundOmitted = true;
    const by = byChannel(buildChannelsOverview(facts).channels);
    expect(by['slack']).toMatchObject({ messages24h: 1 });
    expect(by['slack']!.messages24hFloor).toBeUndefined();
    // iMessage reports no omission — its count is exact as before.
    expect(by['imessage']).toMatchObject({ messages24h: 1 });
    expect(by['imessage']!.messages24hFloor).toBeUndefined();
  });

  it('reads inbox stamps as Eastern wall time on any host zone', () => {
    // "2026-11-17 12:00" ET is 17:00Z under EST — the host's own zone never enters.
    expect(parseInboxAt('2026-11-17 12:00')).toBe(Date.parse('2026-11-17T17:00:00Z'));
    // Summer stamps read EDT (UTC-4), not a fixed offset.
    expect(parseInboxAt('2026-07-04 09:30')).toBe(Date.parse('2026-07-04T13:30:00.000Z'));
    // Non-wall shapes keep the Date.parse fallback; unreadable stays NaN.
    expect(parseInboxAt('2026-11-17T12:00:00Z')).toBe(Date.parse('2026-11-17T12:00:00Z'));
    expect(Number.isFinite(parseInboxAt('not a stamp'))).toBe(false);
    expect(Number.isFinite(parseInboxAt('2026-13-40 99:99'))).toBe(false);
  });

  it('merges owner-thread delivery receipts into last outbound: newest proven wins, receipt-less channels stay unknown', () => {
    const facts = connectedFacts();
    facts.outboundAt = {
      email: hoursAgo(1), telegram: hoursAgo(2), desktop: hoursAgo(5),
      slack: hoursAgo(0.25), imessage: hoursAgo(5),
    };
    const by = byChannel(buildChannelsOverview(facts).channels);
    expect(by['email']!.lastOutboundAt).toBe(hoursAgo(1));
    expect(by['telegram']!.lastOutboundAt).toBe(hoursAgo(2));
    expect(by['desktop']!.lastOutboundAt).toBe(hoursAgo(5));
    // The receipt is newer than the dedicated reply store's hoursAgo(0.5).
    expect(by['slack']!.lastOutboundAt).toBe(hoursAgo(0.25));
    // The dedicated reply store's hoursAgo(3) is newer than the receipt's hoursAgo(5).
    expect(by['imessage']!.lastOutboundAt).toBe(hoursAgo(3));
    // No owner-channel receipts exist for these — honest unknown, never a guess.
    for (const channel of ['mobile', 'page', 'cli'] as const) {
      expect(by[channel]!.lastOutboundAt).toBe('unknown');
    }
  });

  it('flags last-outbound rows only on receipt-capable channels when the tail coverage is partial', () => {
    const facts = connectedFacts();
    facts.outboundReceiptsPartial = true;
    facts.outboundAt = { telegram: hoursAgo(2), desktop: hoursAgo(5) };
    const by = byChannel(buildChannelsOverview(facts).channels);
    // Every channel inside the receipts vocabulary can have an outbound the
    // bounded tail failed to observe.
    for (const channel of ['email', 'telegram', 'imessage', 'desktop', 'slack'] as const) {
      expect(by[channel]!.lastOutboundReceiptsPartial).toBe(true);
    }
    // mobile, page and cli have no owner-channel receipts — the flag would
    // claim a gap that cannot exist for them.
    for (const channel of ['mobile', 'page', 'cli'] as const) {
      expect(by[channel]!.lastOutboundReceiptsPartial).toBeUndefined();
    }
    // A complete receipt read never flags.
    const clean = connectedFacts();
    clean.outboundAt = { telegram: hoursAgo(2) };
    const cleanBy = byChannel(buildChannelsOverview(clean).channels);
    expect(cleanBy['telegram']!.lastOutboundReceiptsPartial).toBeUndefined();
  });

  it('a proven receipt fills an unreadable or empty dedicated reply store', () => {
    const facts = connectedFacts();
    facts.relay.slack = { inbound: 'unknown', replies: 'unknown' };
    facts.relay.imessage = { inbound: [hoursAgo(4)], replies: [] };
    facts.outboundAt = { slack: hoursAgo(1), imessage: hoursAgo(2) };
    const by = byChannel(buildChannelsOverview(facts).channels);
    expect(by['slack']!.lastOutboundAt).toBe(hoursAgo(1));
    expect(by['imessage']!.lastOutboundAt).toBe(hoursAgo(2));
    // Without a receipt, an unreadable store still reads unknown and an empty
    // one still reads "never sent" — the receipt adds proof, it never invents it.
    const bare = connectedFacts();
    bare.relay.slack = { inbound: 'unknown', replies: 'unknown' };
    const bareBy = byChannel(buildChannelsOverview(bare).channels);
    expect(bareBy['slack']!.lastOutboundAt).toBe('unknown');
    expect(bareBy['imessage']!.lastOutboundAt).toBe(hoursAgo(3));
  });
});

describe('phm channels (overview CLI)', () => {
  afterEach(() => vi.restoreAllMocks());

  it('--json prints phantom.channels.v1', async () => {
    const out: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { out.push(String(line)); });
    expect(await cmdChannelsOverview(['--json'], async () => connectedFacts())).toBe(0);
    const parsed = JSON.parse(out.join('\n')) as { schema: string; version: number; channels: unknown[] };
    expect(parsed.schema).toBe(CHANNELS_OVERVIEW_SCHEMA);
    expect(parsed.version).toBe(1);
    expect(parsed.channels).toHaveLength(8);
  });

  it('prints a table with failing first, plain words and masked addresses', async () => {
    const facts = connectedFacts();
    facts.health!.channels[1] = health('imessage', { state: 'DEGRADED', missing: ['imessage reply overdue'] });
    const out: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { out.push(String(line)); });
    expect(await cmdChannelsOverview([], async () => facts)).toBe(0);
    expect(out[0]).toMatch(/^channel\s+state\s+last in\s+last out\s+24h\s+pending\s+verified\s+address$/);
    expect(out[1]).toMatch(/^iMessage\s+failing\s+4h ago\s+3h ago\s+1\s+2\s+1\s+\*+4567$/);
    expect(out.join('\n')).toContain('iMessage next: a text is waiting for a reply');
    expect(out.join('\n')).not.toContain('15551234567');
  });

  it('prints the partial-receipts note when a row carries the flag', async () => {
    const facts = connectedFacts();
    facts.outboundReceiptsPartial = true;
    facts.outboundAt = { telegram: hoursAgo(2) };
    const out: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { out.push(String(line)); });
    expect(await cmdChannelsOverview([], async () => facts)).toBe(0);
    expect(out.join('\n')).toContain('note: delivery-receipts tail partial');
    const clean: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { clean.push(String(line)); });
    expect(await cmdChannelsOverview([], async () => connectedFacts())).toBe(0);
    expect(clean.join('\n')).not.toContain('delivery-receipts tail partial');
  });

  it('rejects unknown flags with exit 2', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(await cmdChannelsOverview(['--bogus'], async () => connectedFacts())).toBe(2);
  });

  it('--help still prints usage, naming the bare form', async () => {
    const out: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { out.push(String(line)); });
    expect(await cmdChannels(['--help'])).toBe(0);
    expect(out[0]).toContain('usage: phm channels [--json]');
  });
});

describe('default reader', () => {
  const roots: string[] = [];
  afterEach(() => { for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true }); });

  it('reads an empty home without guessing: built-ins connected, the rest not set up', async () => {
    const root = mkdtempSync(join(tmpdir(), 'channels-overview-'));
    roots.push(root);
    const calls: string[] = [];
    const source = (name: string, configured: boolean): ChannelSource => ({
      configMissing: () => (configured ? [] : [`${name} config`]),
      processAlive: () => false,
      inbound: () => { calls.push(`${name}:inbound`); return []; },
      replies: () => { calls.push(`${name}:replies`); return []; },
    });
    const reader = createDefaultChannelsReader({
      cfg: {} as never, homeDir: root, runsDir: join(root, '.ashlr-runs'), env: {}, now: () => NOW,
      sources: { slack: source('slack', false), imessage: source('imessage', true) },
      mobileDevices: () => 0,
    });
    const facts = await reader();
    // Health stopped early for both; the reader still read each store exactly once.
    expect(calls.sort()).toEqual(['imessage:inbound', 'imessage:replies', 'slack:inbound', 'slack:replies']);
    const view = buildChannelsOverview(facts);
    const by = byChannel(view.channels);
    expect(by['slack']).toMatchObject({ state: 'not-set-up', messages24h: 0, lastInboundAt: null });
    expect(by['imessage']).toMatchObject({ state: 'failing', next: 'run `phm imessage poll --apply` to take waiting texts' });
    expect(by['cli']).toMatchObject({ state: 'connected', verifiedSenders: null });
    expect(by['telegram']).toMatchObject({ state: 'not-set-up', address: null });
    expect(by['mobile']).toMatchObject({ state: 'not-set-up', verifiedSenders: 0 });
    expect(view.channels).toHaveLength(8);
  });

  it('folds the owner-thread delivery journal into last outbound per channel', async () => {
    const root = mkdtempSync(join(tmpdir(), 'channels-overview-'));
    roots.push(root);
    const runsDir = join(root, '.ashlr-runs');
    mkdirSync(join(runsDir, 'leader'), { recursive: true });
    writeFileSync(join(runsDir, 'leader', 'delivery-receipts.jsonl'), [
      { messageId: 'm1', channel: 'telegram', state: 'delivered', at: hoursAgo(2) },
      // A newer failed attempt never claims the outbound time.
      { messageId: 'm1', channel: 'telegram', state: 'failed', at: hoursAgo(0.5) },
      { messageId: 'm1', channel: 'desktop', state: 'delivered', at: hoursAgo(5) },
      { messageId: 'm1', channel: 'email', state: 'delivered', at: hoursAgo(1) },
      { messageId: 'm1', channel: 'slack', state: 'delivered', at: hoursAgo(4) },
      { messageId: 'm1', channel: 'imessage', state: 'delivered', at: hoursAgo(3) },
      // Off-contract channel name: the writer only ever emits owner channels.
      { messageId: 'm1', channel: 'mobile', state: 'delivered', at: hoursAgo(0.1) },
    ].map((r) => JSON.stringify(r)).join('\n') + '\n');
    const source = (name: string): ChannelSource => ({
      configMissing: () => [`${name} config`],
      processAlive: () => false,
      inbound: () => [],
      replies: () => [],
    });
    const reader = createDefaultChannelsReader({
      cfg: {} as never, homeDir: root, runsDir, env: {}, now: () => NOW,
      sources: { slack: source('slack'), imessage: source('imessage') },
      mobileDevices: () => 0,
    });
    const by = byChannel(buildChannelsOverview(await reader()).channels);
    expect(by['telegram']!.lastOutboundAt).toBe(hoursAgo(2));
    expect(by['desktop']!.lastOutboundAt).toBe(hoursAgo(5));
    expect(by['email']!.lastOutboundAt).toBe(hoursAgo(1));
    // The dedicated reply stores read empty, so the receipt is the proven outbound.
    expect(by['slack']!.lastOutboundAt).toBe(hoursAgo(4));
    expect(by['imessage']!.lastOutboundAt).toBe(hoursAgo(3));
    for (const channel of ['mobile', 'page', 'cli'] as const) {
      expect(by[channel]!.lastOutboundAt).toBe('unknown');
    }
  });

  it('folds the Slack send store\'s attempted receipts into pendingOutbound', async () => {
    const root = mkdtempSync(join(tmpdir(), 'channels-overview-'));
    roots.push(root);
    // The same store root `phm channels slack status` and the unified inbox
    // read — under the isolated worker ASHLR_HOME, restored afterwards.
    const storeDir = join(ashlrHome(), 'fleet', 'slack-transport');
    const storePath = join(storeDir, 'messages.json');
    const prior = existsSync(storePath) ? readFileSync(storePath) : null;
    mkdirSync(storeDir, { recursive: true });
    const source = (name: string): ChannelSource => ({
      configMissing: () => [`${name} config`],
      processAlive: () => false,
      inbound: () => [],
      replies: () => [],
    });
    const reader = createDefaultChannelsReader({
      cfg: {} as never, homeDir: root, runsDir: join(root, '.ashlr-runs'), env: {}, now: () => NOW,
      sources: { slack: source('slack'), imessage: source('imessage') },
      mobileDevices: () => 0,
    });
    try {
      writeFileSync(storePath, JSON.stringify({ version: 1, messages: {
        ['a'.repeat(64)]: { channel: 'C0AGENTNET', state: 'attempted', thread: '1731000000.000100' },
        ['b'.repeat(64)]: { channel: 'C0AGENTNET', state: 'sent', ts: '1731000050.000100' },
        ['c'.repeat(64)]: { channel: 'C0AGENTNET', state: 'attempted' },
      } }), { mode: 0o600 });
      // Two attempted receipts — the same count `slack status` reports as
      // uncertainSends; the proved 'sent' receipt never counts.
      expect(byChannel(buildChannelsOverview(await reader()).channels)['slack']!.pendingOutbound).toBe(2);

      // A structurally damaged store proves no count — unknown, never a floor.
      writeFileSync(storePath, '{broken', { mode: 0o600 });
      expect(byChannel(buildChannelsOverview(await reader()).channels)['slack']!.pendingOutbound).toBe('unknown');

      // No store at all is a verified empty one — a proven 0.
      rmSync(storePath);
      expect(byChannel(buildChannelsOverview(await reader()).channels)['slack']!.pendingOutbound).toBe(0);
    } finally {
      if (prior === null) rmSync(storePath, { force: true });
      else writeFileSync(storePath, prior);
    }
  });

  it('flags receipt-capable last-outbound rows when the journal tail is partial', async () => {
    const root = mkdtempSync(join(tmpdir(), 'channels-overview-'));
    roots.push(root);
    const runsDir = join(root, '.ashlr-runs');
    mkdirSync(join(runsDir, 'leader'), { recursive: true });
    // A torn row inside the retained window: a 'delivered' receipt it may
    // have held reads as missing, so last-out rests on partial coverage.
    writeFileSync(join(runsDir, 'leader', 'delivery-receipts.jsonl'), [
      { messageId: 'm1', channel: 'telegram', state: 'delivered', at: hoursAgo(2) },
      'torn row',
    ].map((r) => (typeof r === 'string' ? r : JSON.stringify(r))).join('\n') + '\n');
    const source = (name: string): ChannelSource => ({
      configMissing: () => [`${name} config`],
      processAlive: () => false,
      inbound: () => [],
      replies: () => [],
    });
    const reader = createDefaultChannelsReader({
      cfg: {} as never, homeDir: root, runsDir, env: {}, now: () => NOW,
      sources: { slack: source('slack'), imessage: source('imessage') },
      mobileDevices: () => 0,
    });
    const facts = await reader();
    expect(facts.outboundReceiptsPartial).toBe(true);
    const by = byChannel(buildChannelsOverview(facts).channels);
    for (const channel of ['email', 'telegram', 'imessage', 'desktop', 'slack'] as const) {
      expect(by[channel]!.lastOutboundReceiptsPartial).toBe(true);
    }
    for (const channel of ['mobile', 'page', 'cli'] as const) {
      expect(by[channel]!.lastOutboundReceiptsPartial).toBeUndefined();
    }
    // The proven send still shows — the flag qualifies it, it never hides it.
    expect(by['telegram']!.lastOutboundAt).toBe(hoursAgo(2));
  });

  it('propagates an unreadable pairing store as unknown verified senders', async () => {
    const root = mkdtempSync(join(tmpdir(), 'channels-overview-'));
    roots.push(root);
    const runsDir = join(root, '.ashlr-runs');
    mkdirSync(join(runsDir, 'queue'), { recursive: true });
    writeFileSync(join(runsDir, 'queue', 'telegram-pair.json'), '{broken');
    writeFileSync(join(runsDir, 'queue', 'email-paired.json'), '{broken');
    const source = (name: string): ChannelSource => ({
      configMissing: () => [`${name} config`],
      processAlive: () => false,
      inbound: () => [],
      replies: () => [],
    });
    const reader = createDefaultChannelsReader({
      cfg: {} as never, homeDir: root, runsDir, env: {}, now: () => NOW,
      sources: { slack: source('slack'), imessage: source('imessage') },
      mobileDevices: () => 0,
    });
    const view = buildChannelsOverview(await reader());
    const by = byChannel(view.channels);
    expect(by['telegram']!.verifiedSenders).toBe('unknown');
    expect(by['email']!.verifiedSenders).toBe('unknown');
  });

  it('counts every allowlisted iMessage sender, not just the handle', async () => {
    const root = mkdtempSync(join(tmpdir(), 'channels-overview-'));
    roots.push(root);
    const source = (name: string): ChannelSource => ({
      configMissing: () => [`${name} config`],
      processAlive: () => false,
      inbound: () => [],
      replies: () => [],
    });
    const reader = createDefaultChannelsReader({
      cfg: {
        comms: {
          enabled: true,
          imessageHandle: '+15550001111',
          imessageAllow: ['+15550001111', '+15550002222', '+15550003333', '+15550002222'],
        },
      } as never,
      homeDir: root, runsDir: join(root, '.ashlr-runs'), env: {}, now: () => NOW,
      sources: { slack: source('slack'), imessage: source('imessage') },
      mobileDevices: () => 0,
    });
    const view = buildChannelsOverview(await reader());
    expect(byChannel(view.channels)['imessage']!.verifiedSenders).toBe(3);
  });

  it('flags floored 24 h counts end-to-end when MASON-INBOX exceeds the bounded tail', async () => {
    const root = mkdtempSync(join(tmpdir(), 'channels-overview-'));
    roots.push(root);
    const runsDir = join(root, '.ashlr-runs');
    mkdirSync(join(runsDir, 'leader'), { recursive: true });
    // Well over the 256 KiB tail bound, all inside 24 h — the retained window
    // cannot prove it saw every in-window entry, so counts are floors.
    const entry = (i: number): string =>
      `${NOW.toISOString()} [src:telegram id:tg-${i}] status ping ${'x'.repeat(700)}`;
    writeFileSync(join(runsDir, 'leader', 'MASON-INBOX.md'), `\n${Array.from({ length: 400 }, (_, i) => entry(i)).join('\n')}\n`);
    const source = (name: string): ChannelSource => ({
      configMissing: () => [`${name} config`],
      processAlive: () => false,
      inbound: () => [],
      replies: () => [],
    });
    const reader = createDefaultChannelsReader({
      cfg: {} as never, homeDir: root, runsDir, env: {}, now: () => NOW,
      sources: { slack: source('slack'), imessage: source('imessage') },
      mobileDevices: () => 0,
    });
    const facts = await reader();
    expect(facts.inboxTailTruncated).toBe(true);
    expect(facts.status.inboxTailTruncated).toBe(true);
    const telegram = facts.status.channels.find((c) => c.kind === 'telegram')!;
    expect(telegram.received).toBeGreaterThan(0);
    const by = byChannel(buildChannelsOverview(facts).channels);
    expect(by['telegram']!.messages24hFloor).toBe(true);
    expect(typeof by['telegram']!.messages24h).toBe('number');
    expect(by['slack']!.messages24hFloor).toBeUndefined();
  });

  it('reports config-derived facts as unknown when the main config cannot be read', async () => {
    const root = mkdtempSync(join(tmpdir(), 'channels-overview-'));
    roots.push(root);
    // loadConfigReadOnlyStrict resolves ~/.ashlr/config.json under the isolated
    // worker HOME; snapshot whatever is there and restore it afterwards.
    const configPath = join(homedir(), '.ashlr', 'config.json');
    const prior = existsSync(configPath) ? readFileSync(configPath, 'utf8') : null;
    mkdirSync(join(homedir(), '.ashlr'), { recursive: true });
    writeFileSync(configPath, '{broken');
    try {
      const source = (name: string): ChannelSource => ({
        configMissing: () => [`${name} config`],
        processAlive: () => false,
        inbound: () => [],
        replies: () => [],
      });
      const reader = createDefaultChannelsReader({
        homeDir: root, runsDir: join(root, '.ashlr-runs'), env: {}, now: () => NOW,
        sources: { slack: source('slack'), imessage: source('imessage') },
        mobileDevices: () => 0,
      });
      const view = buildChannelsOverview(await reader());
      const by = byChannel(view.channels);
      // The allowlist is unprovable — never a guessed 0.
      expect(by['imessage']!.verifiedSenders).toBe('unknown');
      // Telegram's configured flag comes from the same unreadable config, so
      // "not set up" would be a guess; it must read unknown instead.
      expect(by['telegram']).toMatchObject({ state: 'unknown', reason: 'the main config could not be read' });
      expect(by['telegram']!.next).toContain('config.json');
      // Stores independent of the main config still report measured values.
      expect(by['mobile']!.verifiedSenders).toBe(0);
    } finally {
      if (prior === null) rmSync(configPath, { force: true });
      else writeFileSync(configPath, prior);
    }
  });
});
