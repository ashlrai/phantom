/**
 * `ashlr fleet channels-status` — the per-inbound-channel rollup on the fleet
 * surface: the same `buildChannelsStatus` projection `phm channels status
 * [--json]` prints and both channels-status MCP tools
 * (`fleet_channels_status` on the isolated fleet server,
 * `ashlr_comms_channels_status` on the native `phm mcp` gateway) serve, so
 * the surfaces can never disagree. One row per inbound channel kind
 * (telegram, email, imessage, mobile, desktop, page, cli) reports
 * configured, credential custody (environment/config/file/none-needed/
 * missing — never the value), paired, received and pendingOutbound
 * counts, lastSeenAt, ready, an optional paused flag and the one plain
 * next step; the `inbox:` line reports the shared inbox read's health
 * (healthy/missing/degraded). `received` counts the bounded inbox tail:
 * when MASON-INBOX.md exceeds that tail the report carries
 * `inboxTailTruncated` and every `received` is a proven floor the table
 * marks ≥n — never a complete total passed off as fact — while
 * `lastSeenAt` stays exact; a source that cannot be read reports
 * 'unknown', never a fabricated 0. An agent confined to `ashlr fleet`
 * answers "which inbound channels are actually carrying mail, which are
 * silently down, and what is the one next step" in one call without
 * shelling out to `phm channels`; `fleet channel-health` stays the
 * Slack/iMessage bridge receipt read, `fleet channel-list`/
 * `fleet channel-presence` the agent-bus channel reads and
 * `fleet comms-diagnose` the fixed-code comms rollup — this is the
 * per-channel configured/credential/pairing/count rollup. --json prints
 * the v:1 ChannelsStatus projection — the same object `phm channels
 * status --json` prints; the human view prints the same lines through
 * the shared `channelsStatusLines` renderer, so the spellings can never
 * disagree. Credential custody reports where a secret lives, never its
 * value, and `next` steps name commands and config keys only. Every
 * store root — config, runs dir, home dir, environment presence — stays
 * server-owned with no --root or --runs-dir retarget. Read-only: the
 * projection joins existing reads, writes nothing, sends nothing, pairs
 * nothing and grants no send, pair, setup, cycle or delivery authority;
 * a throwing read answers unavailable — never an invented all-ready
 * rollup.
 */
import { buildChannelsStatus, channelsStatusLines, type ChannelsStatus } from '../core/fleet/channels.js';

const usage = `Usage: ashlr fleet channels-status [--json]

The fleet spelling of \`phm channels status\` — the same buildChannelsStatus
projection both channels-status MCP tools (fleet_channels_status,
ashlr_comms_channels_status) serve, so the surfaces can never disagree:
one row per inbound channel kind (telegram, email, imessage, mobile,
desktop, page, cli) reporting configured, credential custody
(environment/config/file/none-needed/missing — never the value), paired,
received and pendingOutbound counts, lastSeenAt, ready, an optional
paused flag and the one plain next step, under an inbox: line reporting
the shared inbox read's health (healthy/missing/degraded). received
counts the bounded inbox tail — when MASON-INBOX.md exceeds that tail
the report carries inboxTailTruncated and every received is a proven
floor the table marks ≥n, while lastSeenAt stays exact; a source that
cannot be read reports "unknown", never a fabricated 0. --json prints
the v:1 ChannelsStatus projection — the same object \`phm channels
status --json\` prints; the human view prints the same lines \`phm
channels status\` prints through the shared channelsStatusLines
renderer. Every store root stays server-owned with no --root or
--runs-dir retarget. Read-only — it writes nothing, sends nothing,
pairs nothing and grants no send, pair, setup, cycle or delivery
authority; a throwing read answers
{status:"unavailable",reason:"channels-status-unreadable"} under --json
(unavailable: channels-status-unreadable as text), never an invented
all-ready rollup. Exit 0 on a completed read, 1 when the read cannot
run, 2 on usage.`;

export interface FleetChannelsStatusDeps {
  /** Test seam: the status read itself; default `buildChannelsStatus`. */
  read?: () => ChannelsStatus | Promise<ChannelsStatus>;
}

export async function cmdFleetChannelsStatus(args: string[], deps: FleetChannelsStatusDeps = {}): Promise<number> {
  // --help/-h anywhere prints usage on stdout and exits 0 — the same
  // pre-scan every fleet read runs.
  if (args.includes('--help') || args.includes('-h')) { console.log(usage); return 0; }
  // The read takes no arguments but --json — the same surface
  // `phm channels status [--json]` offers; every other token is a usage
  // error. A refused read answers --json with the standard command
  // envelope on stdout — {schemaVersion, command, readOnly,
  // error:{code,message,fix}} — the same shape the dispatcher-gated fleet
  // verbs print, so a --json consumer never parses prose on stderr for
  // the verdict. --json is read off raw argv because the failing token
  // can precede it.
  if (args.length > 1 || (args.length === 1 && args[0] !== '--json')) {
    if (args.includes('--json')) console.log(JSON.stringify({ schemaVersion: 1, command: 'channels-status', readOnly: true,
      error: { code: 'usage', message: usage, fix: 'Run: phm fleet channels-status --help' } }));
    console.error(usage);
    return 2;
  }
  const read = deps.read ?? (() => buildChannelsStatus());
  try {
    const status = await read();
    if (args[0] === '--json') console.log(JSON.stringify(status));
    else for (const line of channelsStatusLines(status)) console.log(line);
    return 0;
  } catch {
    // The same honest verdict the MCP tools' callers see when the
    // projection itself cannot complete — a read that throws never
    // invents an all-ready rollup.
    const report = { status: 'unavailable', reason: 'channels-status-unreadable' };
    if (args[0] === '--json') console.log(JSON.stringify(report));
    else console.log('unavailable: channels-status-unreadable');
    return 1;
  }
}
