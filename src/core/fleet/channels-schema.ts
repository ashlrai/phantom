/**
 * phantom.channels.v1 — the wire shape of `phm channels --json` and
 * GET /api/channels. Browser-safe (types and constants only) so the desktop
 * Channels pane validates the same schema the CLI prints. Built by
 * channels-overview.ts; additive changes only, bump the version otherwise.
 */
import type { ReceiverChannel } from './channel-envelope.js';

export const CHANNELS_PATH = '/api/channels';
export const CHANNELS_OVERVIEW_SCHEMA = 'phantom.channels.v1';
export const CHANNELS_OVERVIEW_VERSION = 1;

export type ChannelOverviewState = 'connected' | 'not-set-up' | 'failing' | 'unknown';
/** A measured value, or 'unknown' when its source could not be read. */
export type Unknowable<T> = T | 'unknown';

export interface ChannelOverviewRow {
  channel: ReceiverChannel;
  /** Plain display name. */
  label: string;
  state: ChannelOverviewState;
  /** What is wrong (failing) or why the state cannot be told (unknown); null otherwise. */
  reason: string | null;
  /** ISO time of the newest inbound message; null when none was ever seen. */
  lastInboundAt: Unknowable<string | null>;
  /** ISO time of the newest outbound reply; null when none was ever sent. */
  lastOutboundAt: Unknowable<string | null>;
  /** Inbound messages received in the 24 h before `at`. */
  messages24h: Unknowable<number>;
  /** Present (true) only when `messages24h` is a proven floor, not a
   * complete count: the shared inbox file exceeded its bounded tail read
   * and the observed window cannot prove it reached back past the whole
   * 24 h, so entries inside the window were never seen. Absent means the
   * count is complete — or `messages24h` is already 'unknown'. */
  messages24hFloor?: true;
  /** Present (true) only when the owner-thread delivery-receipts journal's
   * bounded tail read was truncated or held damaged rows, so this row's
   * `lastOutboundAt` rests on partial receipt coverage — a channel the
   * fold does not name may still have a newer proven outbound the read
   * never saw, making the shown time the newest proven send rather than a
   * verified latest. Absent means the receipt coverage was complete, or
   * the channel has no owner-channel receipts at all. */
  lastOutboundReceiptsPartial?: true;
  /** Senders the channel has verified; null for local channels with no sender check. */
  verifiedSenders: Unknowable<number> | null;
  /** Outbound work still queued on the channel's send path — the same
   * `pendingOutbound` read `phm channels status` reports, so a nonzero
   * count here is work waiting to go out, not a message already sent.
   * 'unknown' when the queued-outbound store exists but could not be read.
   * null only for Slack: its bridge journals send outcomes rather than
   * holding a send queue, so the status rollup measures no queued-outbound
   * store for it — the local pull channels still report their measured 0. */
  pendingOutbound: Unknowable<number> | null;
  /** The channel's address, masked (last 4 characters at most); null when none is configured. */
  address: string | null;
  /** The one plain next step; null when connected. */
  next: string | null;
}

export interface ChannelsOverview {
  schema: typeof CHANNELS_OVERVIEW_SCHEMA;
  version: typeof CHANNELS_OVERVIEW_VERSION;
  at: string;
  counts: Record<ChannelOverviewState, number>;
  /** Failing first, then unknown, not set up, connected; registry order within a state. */
  channels: ChannelOverviewRow[];
}
