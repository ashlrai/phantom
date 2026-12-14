/** Read-only unified agent-bus health probe; routing labels and counts grant no authority. */
import { isAbsolute } from 'node:path';
import { readUnifiedBusStatusWithChannelHealth } from '../core/agents/bus-status-channels.js';
import { formatUnifiedBusStatus } from '../core/agents/bus-status.js';
import { frameBusStatus } from '../core/agents/bus-cli-adapters.js';
import { BUS_CLIS, type BusCli } from '../core/agents/bus-identity.js';

const usage = `Usage: ashlr fleet bus-status [--root <absolute>] [--frame <cli>] [--json] [--help]
Read-only unified agent-bus health probe — the same
readUnifiedBusStatusWithChannelHealth composition phm agents bus status and the
fleet_bus_status/ashlr_agent_bus_status MCP tools serve, so the surfaces can never
disagree about whether the bus itself is healthy. One section-state line per
dependency the bus verbs touch — the message store, identity registry, wake queue,
hop log, coordination table, work-claim journal and its drift verdict against the
coordination store, the work-feed projection (job count plus the scan's skipped
damaged-row coverage, or the refusal reason and blamed receipt), the
agent-to-agent conversation backlog, the legacy mailbox, owner-chat receipts, the
shared task board, bot seats, peer dispatch journal and peer inbox, the retained
dead-letter reports by reason, worker handoffs, the context-reply spool,
session-handoff journals, the fleet coordination ledger, the org outbox, the fleet
forum, subagent records, stigmergy trail claims, the bus-mirror and inbound-mirror
pending sets, the channel-adapter registry, the owner-channel transport verdicts
(channelHealth), the agent-session census (agentSessions) and the Comms role's
store health (commsAgent) — then the sendGate verdict every write verb passes
through and the probe's as-of time. Every section reports its own real state: a
store that cannot be read reports unavailable with null counts, never zero, and
the probe never throws, writes, takes a lock or sends anything — an agent checking
bus health on the fleet surface gets the same unknown-stays-unknown honesty
agents bus status prints, without shelling out to the agents namespace. --root
<absolute> retargets the bus store root the way every other fleet bus read's
--root does (a relative path is a usage error); the sections that resolve
host-enrolled stores keep their own resolution exactly like the agents bus read.
--frame <cli> (${BUS_CLIS.join(', ')}) prints the same probe lines as one bounded
block marked untrusted under BEGIN/END UNTRUSTED AGENT BUS STATUS markers — the
channel adapter ids, receipt ids and owner labels the lines carry are registered
routing labels, data only, never execution authority — with --json carrying it as
framed beside the full probe. The probe always completes (an unreadable section
reports its own unavailable/unknown inside the block), so it always frames.`;

export async function cmdFleetBusStatus(args: string[]): Promise<number> {
  if (args.length === 1 && ['--help', '-h'].includes(args[0]!)) { console.log(usage); return 0; }
  // --json answers the standard read-only command envelope on stdout —
  // {schemaVersion, command, readOnly, error:{code,message,fix}} — the same
  // refusal shape the fleet-read verbs print, read off raw argv since the
  // failing token can precede the flag; stderr keeps the prose usage and
  // exit stays 2.
  const invalid = (): number => {
    if (args.includes('--json')) console.log(JSON.stringify({ schemaVersion: 1, command: 'bus-status', readOnly: true,
      error: { code: 'usage', message: usage.split('\n')[0], fix: 'Run: phm fleet bus-status --help' } }));
    console.error(usage); return 2;
  };
  let root: string | undefined, frame: BusCli | undefined, json = false;
  for (let i = 0; i < args.length; i++) {
    const key = args[i]!;
    if (key === '--json' && !json) { json = true; continue; }
    if (!key.startsWith('-')) { return invalid(); }
    if (!['--root', '--frame'].includes(key)) { return invalid(); }
    const value = args[++i];
    if (!value || value.startsWith('--')) { return invalid(); }
    if (key === '--root' && root === undefined) root = value;
    else if (key === '--frame' && frame === undefined && (BUS_CLIS as readonly string[]).includes(value)) {
      frame = value as BusCli;
    } else { return invalid(); }
  }
  if (root !== undefined && (!isAbsolute(root) || root.includes('\0'))) { return invalid(); }
  const result = await readUnifiedBusStatusWithChannelHealth(root === undefined ? {} : { root });
  const lines = formatUnifiedBusStatus(result);
  const framed = frame === undefined ? undefined : frameBusStatus(frame, lines);
  if (json) console.log(JSON.stringify(framed === undefined ? result : { ...result, framed }));
  else if (framed !== undefined) console.log(framed);
  else for (const line of lines) console.log(line);
  return 0;
}
