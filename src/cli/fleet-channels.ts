/**
 * `ashlr fleet channels` — the owner-channel reads on the fleet surface:
 * the same `readChannelsOverview`/`buildChannelsStatus` projections and
 * `channelsOverviewLines`/`channelsStatusLines` renderers `phm channels`
 * and `phm channels status` serve and the `fleet_channels_overview`,
 * `ashlr_comms_channels`, `fleet_channels_status` and
 * `ashlr_comms_channels_status` MCP tools return, so the surfaces can
 * never disagree. Bare `fleet channels` answers "which channels can the
 * owner actually reach the Leader on right now" — the
 * `phantom.channels.v1` matrix of one row per channel (email, Telegram,
 * iMessage, mobile, desktop app, Phantom page, terminal, Slack) with
 * connected/not-set-up/failing/unknown state, last inbound/outbound
 * times, 24 h counts (≥-marked floors when coverage is partial), queued
 * outbound, verified senders, a masked address and the one next step —
 * and `fleet channels status` rolls the seven inbound channel kinds up:
 * configured, credential custody (the location, never the value),
 * pairing, received, pending outbound, ready and the next step. The gap
 * this closes: an agent confined to `ashlr fleet` had to shell out to
 * `phm channels` for the one comms question no fleet read covered —
 * `fleet channel-health` proves only the Slack/iMessage bridge receipts
 * and `fleet comms-health` the Telegram poller leg, `fleet comms-status`
 * folds the owner-thread adapters into its rollup and `fleet
 * channel-list`/`channel-read`/`channel-presence` serve the agent-bus
 * channel roster, a different registry entirely. This is the
 * owner-channel surface, not the bus one.
 *
 * The stores stay server-owned: the overview's `ChannelsReader` resolves
 * the real config (strict — an unreadable one reports unknown, never a
 * guessed default), the bounded inbox tail, the Slack/iMessage health
 * and receipt journals, the send store and the remote-device registry
 * under the process home, and the status read merges its options over
 * `{ cfg: loadConfigReadOnly() }` — the read-only config load that
 * returns the same document `loadConfig` bootstraps but never performs
 * the missing-file write a read-only verb must not make. No caller
 * root, path, cwd, clock or environment override is accepted; every
 * token but `--json` (and the `status` sub-verb) is a usage error, a
 * write-looking one included, never a silently dropped argument.
 * `phm channels add`, `reply-state` and the live `slack probe|run`
 * transport verbs keep their own spellings (`fleet reply-state`,
 * `fleet slack`) — none is a read this verb serves.
 *
 * Read-only: both projections join existing reads, write nothing, send
 * nothing, pair nothing, poll nothing and alter no channel configuration;
 * unknown stays unknown — an unreadable store reports 'unknown' or its
 * own degraded verdict, never a fabricated zero — and the reads grant no
 * send, pair, setup, add, cycle, dispatch or delivery authority. Exit 0
 * on a successful read, 2 on usage.
 */
import { rejectUnknownOptions } from './args.js';
import { loadConfigReadOnly } from '../core/config.js';
import {
  buildChannelsStatus,
  type ChannelsStatusOptions,
} from '../core/fleet/channels.js';
import {
  channelsOverviewLines,
  channelsStatusLines,
} from '../core/fleet/channels-render.js';
import {
  readChannelsOverview,
  type ChannelsReader,
} from '../core/fleet/channels-overview.js';

const usage = `Usage: ashlr fleet channels [--json]
       ashlr fleet channels status [--json]

The fleet spellings of the \`phm channels\` owner-channel reads — the same
readChannelsOverview / buildChannelsStatus projections and shared
channelsOverviewLines / channelsStatusLines renderers \`phm channels\`,
\`phm channels status\`, fleet_channels_overview, ashlr_comms_channels,
fleet_channels_status and ashlr_comms_channels_status serve, so the
surfaces can never disagree. Bare \`fleet channels\` prints the
phantom.channels.v1 owner-reachability matrix — one row per channel the
owner can reach the Leader on (email, Telegram, iMessage, mobile,
desktop app, Phantom page, terminal, Slack) with connected / not-set-up /
failing / unknown state, last inbound and outbound times, 24 h counts
(≥-marked floors when coverage is partial), queued outbound, verified
senders, a masked address and the one next step, failing channels
first; \`fleet channels status\` rolls the seven inbound channel kinds up —
configured, credential custody (the location, never the value), pairing,
received, pending outbound, ready and the next step. --json prints the
same documents \`phm channels --json\` and \`phm channels status --json\`
print. This is the owner-channel surface, not the agent-bus channel
roster — that is fleet channel-list / channel-read / channel-presence;
\`phm channels add\`, \`reply-state\` and the live \`slack probe|run\`
transport verbs keep their own spellings. Channel config, pairing and
credential custody stay server-owned under the process home — the status
read loads config read-only, never the bootstrap write — and no caller
root, path or clock is accepted. Read-only — it writes nothing, sends
nothing, polls nothing and grants no send, pair, setup, add, cycle,
dispatch or delivery authority; unknown stays unknown, never a
fabricated zero. Exit 0 read, 2 usage.`;

export interface FleetChannelsDeps {
  /** The overview facts reader — the same `ChannelsReader` seam `phm channels` takes; the default resolves the server-owned stores under the process home. */
  reader?: ChannelsReader;
  /** The status build options — merged over `{ cfg: loadConfigReadOnly() }`, so an injected partial still never triggers `loadConfig`'s missing-file write; tests point `homeDir`/`runsDir`/`cfg` at fixtures. */
  status?: ChannelsStatusOptions;
  output?: (text: string) => void;
  error?: (text: string) => void;
}

/** A refused read answers --json with the standard command envelope on
 * stdout — {schemaVersion, command, readOnly, error:{code,message,fix}} —
 * the same shape the dispatcher-gated fleet verbs print, so a --json
 * consumer never parses prose on stderr for the verdict. --json is read
 * off raw argv because the failing token can precede it. */
function usageError(args: string[], output: (text: string) => void, error: (text: string) => void): number {
  if (args.includes('--json')) output(JSON.stringify({ schemaVersion: 1, command: 'channels', readOnly: true,
    error: { code: 'usage', message: usage, fix: 'Run: phm fleet channels --help' } }));
  error(usage);
  return 2;
}

async function fleetChannelsOverview(args: string[], deps: FleetChannelsDeps, output: (text: string) => void, error: (text: string) => void): Promise<number> {
  const bad = rejectUnknownOptions(args, { flags: ['--json'] });
  if (bad) return usageError(args, output, error);
  const overview = await readChannelsOverview(deps.reader);
  if (args.includes('--json')) {
    output(JSON.stringify(overview, null, 2));
    return 0;
  }
  for (const line of channelsOverviewLines(overview)) output(line);
  return 0;
}

async function fleetChannelsStatus(args: string[], deps: FleetChannelsDeps, output: (text: string) => void, error: (text: string) => void): Promise<number> {
  const bad = rejectUnknownOptions(args, { flags: ['--json'] });
  if (bad) return usageError(args, output, error);
  const options: ChannelsStatusOptions = { ...(deps.status ?? {}) };
  // loadConfigReadOnly returns the same document loadConfig bootstraps —
  // firstRunConfig when absent, defaults on a malformed file — but never
  // performs the missing-file mkdir/write a read-only verb must not make.
  if (options.cfg === undefined) options.cfg = loadConfigReadOnly();
  const status = await buildChannelsStatus(options);
  if (args.includes('--json')) {
    output(JSON.stringify(status, null, 2));
    return 0;
  }
  for (const line of channelsStatusLines(status)) output(line);
  return 0;
}

export async function cmdFleetChannels(args: string[], deps: FleetChannelsDeps = {}): Promise<number> {
  const output = deps.output ?? console.log;
  const error = deps.error ?? console.error;
  // --help/-h anywhere prints usage on stdout and exits 0 — the same
  // pre-scan every fleet read runs, ahead of the argument check so a
  // help token can never be mistaken for a value.
  if (args.includes('--help') || args.includes('-h')) { output(usage); return 0; }
  const [sub, ...rest] = args;
  // Bare `fleet channels` (with or without --json) is the overview, the
  // same shape `phm channels [--json]` takes; `status` is the only
  // sub-verb — `phm channels`'s add/reply-state/slack keep their own
  // fleet spellings and are not reads this verb serves.
  if (sub === 'status') return fleetChannelsStatus(rest, deps, output, error);
  if (sub === undefined || sub === '--json') return fleetChannelsOverview(args, deps, output, error);
  return usageError(args, output, error);
}
