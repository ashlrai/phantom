/**
 * `ashlr fleet channels-overview` — the owner-channel matrix on the fleet
 * surface: the same `readChannelsOverview` projection `phm channels
 * [--json]`, GET /api/channels, the isolated fleet server's
 * `fleet_channels_overview` and the native `ashlr_comms_channels` tool
 * serve, so the surfaces can never disagree. One read-only
 * `phantom.channels.v1` read answers "which channels can the owner reach
 * the Leader on right now" — one row per channel (email, Telegram,
 * iMessage, mobile, desktop app, Phantom page, terminal, Slack) reporting
 * connected, not-set-up, failing or unknown with last inbound/outbound
 * times, 24 h message counts (a proven floor reads "≥n", never a
 * complete total passed off as fact), queued outbound
 * (`pendingOutbound`), verified senders, the masked address (last four
 * characters at most) and the one plain next step when the channel is
 * not connected; failing channels sort first and
 * `lastOutboundReceiptsPartial` keeps a bounded receipt tail honest.
 * The gap this closes: an agent confined to `ashlr fleet` had the
 * per-bridge `fleet channel-health` verdicts and the owner-thread
 * `fleet comms-status` rollup but no fleet spelling for the channel
 * matrix itself — the one read that names every owner-reachable channel
 * and its next step in a single call. Every store root — config, inbox,
 * email-drop, bridge health, remote-device registry, delivery receipts —
 * stays server-owned inside `createDefaultChannelsReader`, so no caller
 * root, path, home or clock is accepted. `--json` prints the
 * `phantom.channels.v1` object verbatim, byte-identical to `phm channels
 * --json`; the default prints the same `channelsOverviewLines` table
 * `phm channels` renders. Read-only: the projection only joins existing
 * reads, writes nothing, sends nothing, pairs nothing and grants no
 * send, pairing, dispatch or delivery authority; a throwing read
 * propagates the same way `phm channels` does — never an invented
 * healthy or unavailable matrix. Exit 0 read, 2 usage.
 */
import {
  channelsOverviewLines,
  readChannelsOverview,
  type ChannelsOverview,
} from '../core/fleet/channels-overview.js';

const usage = `Usage: ashlr fleet channels-overview [--json]

The fleet spelling of \`phm channels [--json]\` — the same
readChannelsOverview projection, masked-address and unknown-stays-unknown
rules, so the surfaces can never disagree: one phantom.channels.v1 read
answering which channels the owner can reach the Leader on — per-channel
state (connected, not set up, failing, unknown), last inbound/outbound
times, 24 h counts (a proven floor reads ≥n), queued outbound, verified
senders, the masked address and the one next step. Every store root stays
server-owned — config, inbox, email-drop, bridge health, remote-device
registry and delivery receipts resolve inside createDefaultChannelsReader
and cannot be retargeted by a caller root, path, HOME or clock. --json
prints the phantom.channels.v1 object verbatim, byte-identical to
\`phm channels --json\`; otherwise the same channelsOverviewLines table
\`phm channels\` prints. Read-only — it writes nothing, sends nothing,
pairs nothing and grants no send, pairing, dispatch or delivery
authority; a throwing read propagates the same way \`phm channels\` does.
Exit 0 read, 2 usage.`;

export interface FleetChannelsOverviewDeps {
  /** The overview read; tests inject a bound read or a spy. Production runs `readChannelsOverview` over the same server-owned roots `phm channels` resolves — built lazily so an injected read never touches the real home. */
  overview?: () => Promise<ChannelsOverview>;
  output?: (text: string) => void;
  error?: (text: string) => void;
}

export async function cmdFleetChannelsOverview(args: string[], deps: FleetChannelsOverviewDeps = {}): Promise<number> {
  const output = deps.output ?? console.log;
  const error = deps.error ?? console.error;
  // --help/-h anywhere prints usage on stdout and exits 0 — the same
  // pre-scan every fleet read runs, ahead of the argument check so a
  // help token can never be mistaken for a value.
  if (args.includes('--help') || args.includes('-h')) { output(usage); return 0; }
  // The overview read takes no arguments but --json — the same surface
  // `phm channels [--json]` offers; every other token is a usage error, a
  // write-looking one included, never a silently dropped argument. A
  // refused read answers --json with the standard command envelope on
  // stdout — {schemaVersion, command, readOnly, error:{code,message,fix}}
  // — the same shape the dispatcher-gated fleet verbs print, so a --json
  // consumer never parses prose on stderr for the verdict. --json is read
  // off raw argv because the failing token can precede it.
  if (args.length > 1 || (args.length === 1 && args[0] !== '--json')) {
    if (args.includes('--json')) output(JSON.stringify({ schemaVersion: 1, command: 'channels-overview', readOnly: true,
      error: { code: 'usage', message: usage, fix: 'Run: phm fleet channels-overview --help' } }));
    error(usage);
    return 2;
  }
  const overview = await (deps.overview ?? (() => readChannelsOverview()))();
  // --json prints the phantom.channels.v1 object verbatim — byte-identical
  // to `phm channels --json`; the default prints the same
  // channelsOverviewLines table the channels spelling renders, so the
  // surfaces can never disagree.
  if (args[0] === '--json') output(JSON.stringify(overview, null, 2));
  else output(channelsOverviewLines(overview).join('\n'));
  return 0;
}
