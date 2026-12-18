/**
 * `ashlr fleet channels-overview` - the fleet spelling of bare `phm
 * channels [--json]`: the `phantom.channels.v1` owner-reachability matrix
 * (`readChannelsOverview`) that `fleet_channels_overview` and
 * `ashlr_comms_channels` also serve. One row per owner channel (email,
 * Telegram, iMessage, mobile, desktop app, Phantom page, terminal, Slack)
 * with connected / not-set-up / failing / unknown state, last inbound and
 * outbound times, 24 h counts (≥-marked floors when coverage is partial),
 * queued outbound, verified senders, a masked address and the one next
 * step. The human view prints through the shared `channelsOverviewLines`
 * renderer `phm channels` uses, so the spellings can never disagree.
 * `fleet channels-status` is the per-inbound-kind rollup; the agent-bus
 * roster is `fleet channel-list`. Every store stays server-owned: no root,
 * path or clock override. Read-only - writes nothing, sends nothing and
 * grants no send, pair, setup or delivery authority; unknown stays unknown.
 * Exit 0 read, 2 usage.
 */
import {
  channelsOverviewLines,
  readChannelsOverview,
  type ChannelsReader,
} from '../core/fleet/channels-overview.js';

const usage = `Usage: ashlr fleet channels-overview [--json]

The fleet spelling of \`phm channels\` - the phantom.channels.v1
owner-reachability matrix fleet_channels_overview and ashlr_comms_channels
also serve: one row per owner channel with connected / not-set-up /
failing / unknown state, last inbound and outbound times, 24 h counts
(≥-marked floors when coverage is partial), queued outbound, verified
senders, a masked address and the one next step. --json prints the same
document \`phm channels --json\` prints. Per-inbound-kind rollup is
fleet channels-status; the agent-bus roster is fleet channel-list. Read-only;
unknown stays unknown, never a fabricated zero. Exit 0 read, 2 usage.`;

export interface FleetChannelsOverviewDeps {
  /** Test seam: the facts reader; the default resolves the server-owned stores. */
  reader?: ChannelsReader;
}

export async function cmdFleetChannelsOverview(args: string[], deps: FleetChannelsOverviewDeps = {}): Promise<number> {
  if (args.includes('--help') || args.includes('-h')) { console.log(usage); return 0; }
  if (args.length > 1 || (args.length === 1 && args[0] !== '--json')) {
    if (args.includes('--json')) console.log(JSON.stringify({ schemaVersion: 1, command: 'channels-overview', readOnly: true,
      error: { code: 'usage', message: usage, fix: 'Run: phm fleet channels-overview --help' } }));
    console.error(usage);
    return 2;
  }
  const overview = await readChannelsOverview(deps.reader);
  if (args.includes('--json')) console.log(JSON.stringify(overview, null, 2));
  else for (const line of channelsOverviewLines(overview)) console.log(line);
  return 0;
}
