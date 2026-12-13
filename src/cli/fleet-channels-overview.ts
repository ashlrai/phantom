/**
 * `ashlr fleet channels-overview` — the owner-channel matrix on the fleet
 * surface: the same `readChannelsOverview` projection `phm channels
 * [--json]`, GET /api/channels and both channels-overview MCP tools
 * (`fleet_channels_overview` on the isolated fleet server,
 * `ashlr_comms_channels` on the native `phm mcp` gateway) serve, so the
 * surfaces can never disagree. One row per channel the owner can reach
 * the Leader on (email, Telegram, iMessage, mobile, desktop app, Phantom
 * page, terminal, Slack) reports connected, not-set-up, failing or
 * unknown with last inbound/outbound times, 24 h message counts, queued
 * outbound, verified senders, the masked address and the one plain next
 * step; a channel whose source cannot be read reports unknown — never a
 * guessed zero — and `messages24hFloor`/`lastOutboundReceiptsPartial`
 * mark proven floors when a bounded read could not cover the window. An
 * agent confined to `ashlr fleet` answers "which channels can actually
 * reach the owner right now, which are silently down, and what is the
 * one next step" in one call without shelling out to `phm channels`;
 * `fleet channel-health` stays the Slack/iMessage bridge receipt read,
 * `fleet channel-list`/`fleet channel-presence` the agent-bus channel
 * reads and `fleet comms-diagnose` the fixed-code comms rollup — this is
 * the owner-reachability matrix. --json prints the phantom.channels.v1
 * projection — the same object `phm channels --json` prints; the human
 * view prints the same table through the shared `channelsOverviewLines`
 * renderer, so the spellings can never disagree. Addresses leave masked
 * (last four characters at most) and reasons/next steps path- and
 * email-redacted by the projection. Every store root — config, inbox,
 * email-drop, bridge health, remote-device registry, delivery receipts —
 * stays server-owned with no --root or --runs-dir retarget. Read-only:
 * the projection joins existing reads, writes nothing, sends nothing and
 * grants no send, pairing, setup, dispatch or delivery authority; a
 * throwing read answers unavailable — never an invented healthy matrix.
 */
import { channelsOverviewLines, readChannelsOverview, type ChannelsOverview } from '../core/fleet/channels-overview.js';

const usage = `Usage: ashlr fleet channels-overview [--json]

The fleet spelling of \`phm channels\` — the same readChannelsOverview
projection GET /api/channels and both channels-overview MCP tools
(fleet_channels_overview, ashlr_comms_channels) serve, so the surfaces
can never disagree: one row per channel the owner can reach the Leader
on — connected, not-set-up, failing or unknown, with last inbound and
outbound times, 24 h message counts (≥-marked when only a proven floor),
queued outbound, verified senders, the masked address and the one plain
next step. A channel whose source cannot be read reports unknown —
never a guessed zero — and a throwing read answers
{status:"unavailable",reason:"channels-overview-unreadable"} under
--json (unavailable: channels-overview-unreadable as text), never an
invented healthy matrix. --json prints the phantom.channels.v1
projection — the same object \`phm channels --json\` prints; the human
view prints the same table \`phm channels\` prints through the shared
channelsOverviewLines renderer. Read-only — it writes nothing, sends
nothing, pairs nothing and grants no send, pairing, setup, dispatch or
delivery authority. Exit 0 on a completed read, 1 when the read cannot
run, 2 on usage.`;

export interface FleetChannelsOverviewDeps {
  /** Test seam: the overview read itself; default `readChannelsOverview`. */
  read?: () => Promise<ChannelsOverview>;
}

export async function cmdFleetChannelsOverview(args: string[], deps: FleetChannelsOverviewDeps = {}): Promise<number> {
  // --help/-h anywhere prints usage on stdout and exits 0 — the same
  // pre-scan every fleet read runs.
  if (args.includes('--help') || args.includes('-h')) { console.log(usage); return 0; }
  // The read takes no arguments but --json — the same surface
  // `phm channels [--json]` offers; every other token is a usage error. A
  // refused read answers --json with the standard command envelope on
  // stdout — {schemaVersion, command, readOnly, error:{code,message,fix}}
  // — the same shape the dispatcher-gated fleet verbs print, so a --json
  // consumer never parses prose on stderr for the verdict. --json is read
  // off raw argv because the failing token can precede it.
  if (args.length > 1 || (args.length === 1 && args[0] !== '--json')) {
    if (args.includes('--json')) console.log(JSON.stringify({ schemaVersion: 1, command: 'channels-overview', readOnly: true,
      error: { code: 'usage', message: usage, fix: 'Run: phm fleet channels-overview --help' } }));
    console.error(usage);
    return 2;
  }
  const read = deps.read ?? readChannelsOverview;
  try {
    const overview = await read();
    if (args[0] === '--json') console.log(JSON.stringify(overview));
    else for (const line of channelsOverviewLines(overview)) console.log(line);
    return 0;
  } catch {
    // The same honest verdict the MCP tools report when the projection
    // itself cannot complete — a read that throws never invents an
    // all-connected matrix.
    const report = { status: 'unavailable', reason: 'channels-overview-unreadable' };
    if (args[0] === '--json') console.log(JSON.stringify(report));
    else console.log('unavailable: channels-overview-unreadable');
    return 1;
  }
}
