/**
 * `ashlr fleet channels` — the owner comms-channel reads on the fleet
 * surface: the same `readChannelsOverview`/`buildChannelsStatus`
 * projections `phm channels` and `phm channels status --json` run and the
 * `fleet_channels_overview`/`fleet_channels_status`/`ashlr_comms_channels`/
 * `ashlr_comms_channels_status` MCP tools serve, rendered through the one
 * shared `channelsOverviewLines`/`channelsStatusLines` formatter, so the
 * surfaces can never disagree. Bare `channels` (or `channels overview`)
 * prints the `phantom.channels.v1` owner-reachability matrix — one row per
 * channel the owner can reach the Leader on (email, Telegram, iMessage,
 * mobile, desktop app, Phantom page, terminal, Slack) with connected /
 * not-set-up / failing / unknown state, last inbound/outbound times, 24 h
 * counts, queued outbound, verified senders, a masked address and the one
 * next step; `channels status` prints the inbound rollup — per-channel
 * configured/credential/paired/received/pending/last-seen/ready rows plus
 * the shared inbox health. A channel whose source cannot be read reports
 * unknown — never a guessed zero — and floor counts read "≥n". The
 * `phm channels add|reply-state|slack` spellings stay where they are:
 * `add` writes config, `reply-state` is `fleet reply-state`, and `slack`
 * is `fleet slack`. Config, runs dir, home dir and every store root stay
 * server-owned — no caller root, path, cwd or clock is accepted. Read-only:
 * the projections only join existing reads, write nothing and send
 * nothing; addresses leave masked and reasons/next steps redacted. Exit 0
 * on a completed read, 2 on invalid input or usage.
 */
import { rejectUnknownOptions } from './args.js';
import { buildChannelsStatus, channelsStatusLines, type ChannelsStatus } from '../core/fleet/channels.js';
import {
  channelsOverviewLines, readChannelsOverview, type ChannelsOverview,
} from '../core/fleet/channels-overview.js';

const usage = `Usage: ashlr fleet channels [overview] [--json] [--help]
       ashlr fleet channels status [--json] [--help]
The fleet spellings of \`phm channels\` and \`phm channels status\` — the same
readChannelsOverview/buildChannelsStatus projections and
channelsOverviewLines/channelsStatusLines human rendering the comms spelling
and the fleet_channels_overview/fleet_channels_status MCP tools serve, so the
surfaces can never disagree. Bare \`channels\` or \`channels overview\` prints
the phantom.channels.v1 owner-reachability matrix (one row per channel the
owner can reach the Leader on: state, last in/out, 24h, pending, verified,
masked address, next step); \`channels status\` prints the inbound rollup
(configured, credential custody, paired, received, pending outbound, last
seen, ready per channel plus inbox health). --json prints the projection
verbatim. \`phm channels add|reply-state|slack\` keep their own spellings —
add writes config, reply-state is \`fleet reply-state\`, slack is
\`fleet slack\`. Every store root stays server-owned; read-only, sends
nothing. Exit 0 on a completed read, 2 on invalid input or usage.`;

export interface FleetChannelsDeps {
  /** The owner-channel matrix read; defaults to `readChannelsOverview`. Tests inject a bound read or a spy. */
  overview?: () => Promise<ChannelsOverview>;
  /** The inbound rollup read; defaults to `buildChannelsStatus`. Tests inject a bound read or a spy. */
  status?: () => Promise<ChannelsStatus>;
  output?: (text: string) => void;
  error?: (text: string) => void;
}

function usageError(error: (text: string) => void): number {
  error(usage);
  return 2;
}

/** The first bare operand that is not a value-flag's argument, if any. */
function strayOperand(args: string[]): string | undefined {
  for (const arg of args) {
    if (!arg.startsWith('-')) return arg;
  }
  return undefined;
}

async function fleetChannelsOverview(args: string[], deps: FleetChannelsDeps): Promise<number> {
  const output = deps.output ?? console.log;
  const error = deps.error ?? console.error;
  const bad = rejectUnknownOptions(args, { flags: ['--json'] });
  if (bad || strayOperand(args) !== undefined) return usageError(error);
  const overview = await (deps.overview ?? (() => readChannelsOverview()))();
  if (args.includes('--json')) output(JSON.stringify(overview, null, 2));
  else output(channelsOverviewLines(overview).join('\n'));
  return 0;
}

async function fleetChannelsStatus(args: string[], deps: FleetChannelsDeps): Promise<number> {
  const output = deps.output ?? console.log;
  const error = deps.error ?? console.error;
  const bad = rejectUnknownOptions(args, { flags: ['--json'] });
  if (bad || strayOperand(args) !== undefined) return usageError(error);
  const status = await (deps.status ?? (() => buildChannelsStatus()))();
  if (args.includes('--json')) output(JSON.stringify(status, null, 2));
  else output(channelsStatusLines(status).join('\n'));
  return 0;
}

export async function cmdFleetChannels(args: string[], deps: FleetChannelsDeps = {}): Promise<number> {
  const output = deps.output ?? console.log;
  // --help/-h anywhere prints usage on stdout and exits 0 — the same
  // pre-scan every fleet verb runs, ahead of any option parse or read.
  if (args.includes('--help') || args.includes('-h')) { output(usage); return 0; }
  const [sub, ...rest] = args;
  if (sub === 'status') return fleetChannelsStatus(rest, deps);
  if (sub === 'overview') return fleetChannelsOverview(rest, deps);
  // Bare `channels` — including `channels --json` — is the overview; the
  // whole argv is then the overview's own flag list to validate, so a
  // leading flag never reads as a sub-verb and a stray operand still
  // refuses inside the overview's arg check.
  return fleetChannelsOverview(args, deps);
}
