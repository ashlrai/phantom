/**
 * Comms channels MCP adapter: the owner-channel matrix —
 * `readChannelsOverview`, the same `phantom.channels.v1` projection
 * `phm channels` and GET /api/channels serve. Served twice off this one
 * implementation: `fleet_channels_overview` on the isolated
 * phantom-fleet server (through the `src/mcp/fleet-channels-overview.ts`
 * shim) and `ashlr_comms_channels` on the native `phm mcp` gateway
 * (`handleCommsChannelsTool`), so the two surfaces can never disagree
 * on the argument rule or a row's state.
 *
 * `ashlr_comms` answers only the enabled/transport/request-count
 * slice, `ashlr_comms_thread`/`ashlr_comms_owner_history` the owner
 * thread, `ashlr_comms_inbox` the ranked pending items and
 * `ashlr_comms_diagnose` the fixed-code health rollup; none answers
 * "which channels can actually reach the owner right now, which are
 * silently down, and what is the one next step" in one call, so an
 * MCP-connected agent on the native gateway had to shell out to
 * `phm channels` for the one comms question no native read covered.
 *
 * One row per channel the owner can reach the Leader on (email,
 * Telegram, iMessage, mobile, desktop app, Phantom page, terminal,
 * Slack) reports connected, not-set-up, failing or unknown with last
 * inbound/outbound times, 24 h message counts, queued outbound
 * (`pendingOutbound` — the `phm channels status` ledger's count, or on
 * Slack the send store's unconfirmed `attempted` sends `slack status`
 * counts as `uncertainSends`), verified
 * senders, the one plain next step and a masked address (last four
 * characters at most; reasons and next steps are path- and
 * email-redacted by the projection). A channel whose source cannot be
 * read reports `unknown` — never a guessed zero — counts stay measured,
 * and `messages24hFloor`/`lastOutboundReceiptsPartial` mark proven
 * floors when a bounded read could not cover the window, so partial
 * coverage never passes as complete.
 *
 * No arguments: every store root — config, inbox, email-drop, bridge
 * health, remote-device registry, delivery receipts — stays
 * server-owned, so unknown keys, caller roots, paths and working
 * directories are refused before the read runs. Read-only: the
 * projection only joins existing reads, writes nothing and sends
 * nothing; addresses leave masked and reasons/next steps redacted, a
 * throwing overview read reports `unavailable`, never an invented
 * healthy matrix. Routing labels are untrusted data; the tool grants
 * no send, pairing, dispatch or merge authority.
 */
import { readChannelsOverview, type ChannelsOverview } from '../fleet/channels-overview.js';

/** The overview takes no caller input — every store root stays server-owned. */
export function parseCommsChannelsArgs(args: Record<string, unknown>): Record<string, never> | null {
  return Object.keys(args).length === 0 ? {} : null;
}

export interface CommsChannelsDeps {
  /** Overview read; defaults to the shared `readChannelsOverview` projection `phm channels` runs. Tests inject a bound read or a spy. */
  overview?: () => Promise<ChannelsOverview>;
}

interface CommsChannelsMeta {
  schemaVersion: 1;
  snapshotKind: 'local-persisted';
  authority: 'none';
  generatedAt: string;
}

/** The shared overview union with the MCP envelope metadata on every member. */
export type CommsChannelsResult = CommsChannelsMeta & (
  | ChannelsOverview
  | { status: 'unavailable'; reason: 'channels-overview-unreadable' }
);

/**
 * One owner-channel matrix through the shared `readChannelsOverview`
 * read — the identical projection `phm channels` and
 * `fleet_channels_overview` run, so per-channel states, masked
 * addresses and unknown-stays-unknown honesty can never diverge
 * between the CLI, the web pane and either MCP surface. The
 * projection's `at` stays the read's own time beside the envelope's
 * `generatedAt`; a throwing read (unreadable config, inbox or status
 * store the projection does not isolate) reports `unavailable` —
 * never an empty or all-connected matrix passed off as fact.
 */
export async function readCommsChannels(
  deps: CommsChannelsDeps = {},
): Promise<CommsChannelsResult> {
  const overview = deps.overview ?? (() => readChannelsOverview());
  const meta: CommsChannelsMeta = {
    schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
    generatedAt: new Date().toISOString(),
  };
  try {
    return { ...meta, ...(await overview()) };
  } catch {
    return { ...meta, status: 'unavailable' as const, reason: 'channels-overview-unreadable' as const };
  }
}

/**
 * Execute one `ashlr_comms_channels` call on the native gateway.
 * Malformed arguments come back as an `{ error }` refusal payload (the
 * native pipeline flags it `isError`); a well-formed call returns the
 * channel matrix — a throwing read keeps its own `unavailable` status
 * and reason rather than an invented healthy matrix.
 */
export async function handleCommsChannelsTool(args: Record<string, unknown>): Promise<unknown> {
  const parsed = parseCommsChannelsArgs(args);
  if (parsed === null) return { error: 'invalid' };
  return readCommsChannels();
}
