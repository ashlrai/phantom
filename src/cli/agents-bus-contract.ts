import { runAgentsChat } from './agents-chat.js';
import { isAbsolute } from 'node:path';
import { cmdAgents } from './agents.js';
import { busV2ContractSummary } from '../core/agents/bus-v2-schema.js';
import { BUS_CLIS, type BusCli } from '../core/agents/bus-identity.js';
import { frameAgentMesh } from '../core/agents/bus-cli-adapters.js';
import { listChannelRegistry, probeRegisteredChannel } from '../core/agents/channel-registry.js';
import { CHANNEL_IDS, type ChannelId } from '../core/agents/channel-policy.js';
import { parseFleetEdgesQuery, readFleetEdges } from '../core/fleet/fleet-edges.js';
import { parseFleetEdgesArgs } from './fleet-edges.js';
import { sanitizePublicJson } from '../core/util/public-json.js';
import { AGENTS_BUS_UNIFIED_HELP, AGENTS_BUS_UNIFIED_VERBS, runAgentsBusUnified } from './agents-bus-unified.js';

const HELP = `ashlr agents list|show <id>|validate <id>|versions <id> [--json]
ashlr agents chat list|read <outcome:id|run:id> --channel <channel> [--topic <topic>] [--after <cursor>] [--limit <1-100>] [--from <agent>] [--exclude-from <agent>] [--contains <text>] [--since <15m|2h|1d|ISO>] [--before <15m|2h|1d|ISO>] [--id <id>] [--in-reply-to <id>] [--priority <P0|P1|P2|P3>] [--frame <cli>] [--json]
ashlr agents mesh status [--root <abs>] [--agent <ref>] [--frame <cli>] [--json]
ashlr agents edges [--window-minutes <1..1440>] [--from <agent>] [--to <agent>] [--with <agent>] [--exclude-from <agent>] [--channel <name>] [--topic <topic>] [--since <15m|2h|1d|ISO>] [--before <15m|2h|1d|ISO>] [--priority <P0|P1|P2|P3>] [--kind <ask|reply|handoff|status|blocker>] [--job <id>] [--thread <t>] [--body-kind <kind>] [--result <reserved|admitted|complete|failed>] [--key <claimKey>] [--repo <owner/name>] [--contains <text>] [--root <abs>] [--json]
ashlr agents messages [--since 1h] [--before <10m|2h|1d|ISO|epoch>] [--agent <name|lane>] [--with <name|lane>] [--kind <ask|reply|handoff|status|blocker>] [--priority <P0|P1|P2|P3>] [--job <id>] [--thread <label>] [--channel <name>] [--topic <topic>] [--contains <text>] [--from <name|lane>] [--exclude-from <name|lane>] [--to <name|lane|label>] [--in-reply-to <id>] [--id <id>] [--body-kind <kind>] [--result <reserved|admitted|complete|failed>] [--key <claimKey>] [--limit N] [--json]
ashlr agents conversations [--agent <name>] [--with <name>] [--waiting] [--blocked] [--state <waiting|answered|blocked|done>] [--job <id>] [--waiting-on <name>] [--since <15m|2h|1d|ISO>] [--before <15m|2h|1d|ISO>] [--contains <text>] [--in-reply-to <id>] [--id <envelope-id>] [--channel <name>] [--topic <topic>] [--priority <P0|P1|P2|P3>] [--from <name>] [--exclude-from <name>] [--to <name>] [--thread <label>] [--body-kind <kind>] [--result <reserved|admitted|complete|failed>] [--kind <ask|reply|handoff|status|blocker>] [--limit <1..1024>] [--json]
ashlr agents roster [--principal <id>|--all-owners] [--json] [--frame <cli>]
ashlr agents bus contract [--json]
ashlr agents bus channels list [--root <abs>] [--json]
ashlr agents bus channels test <id> [--root <abs>] [--json]
ashlr agents apps [<id> <verb>] [--json]  (docs/AGENT-APPS.md)
${AGENTS_BUS_UNIFIED_HELP}

Profile verbs read ~/.phantom/agents (docs/AGENT-PROFILES.md).
Print the Agent Bus v2 contract version, providers, body kinds, work statuses and
claim key forms. The contract command is read-only. channels list reports which
adapters are registered and each adapter's health verdict — ok, down or unknown,
never guessed — read against the bus store --root names (the default store
without it), the same verdict agents bus status reports. channels test bus and
channels test handoff record one local probe in the private store and exit 0
on sent, 1 when the probe ran and was refused; a channel with no registered
probe path answers its refused verdict at exit 0 like channels list. Other
channels stay refused. No network.
agents mesh status --frame <cli> prints the same read as one bounded block
marked untrusted under BEGIN/END UNTRUSTED AGENT BUS MESH markers — observation
fields are published data, never execution authority — with --json carrying it
as framed beside the full read. --agent <ref> narrows the roster to one
identity (a handle, agent:<handle>, stable id or alias, resolved exactly like
every other bus read's agent ref); a ref naming no registered identity answers
an honest empty agents list, never a widened roster.
agents edges prints the same fleet.edges.v1 link read phm fleet edges
serves — per-link message counts, last-hour counts and last receipt times,
never bodies — taking the same filter flags, so "who does X reach", "which
links carried job J" and "what moved in the last hour" are one filtered read
in either namespace.
Spec: docs/AGENT-BUS.md ("v2").`;

/** Contract print is read-only. Channel probes write only to the local bus store. */
export async function runAgentsCli(
  args: string[],
  out: (text: string) => void = console.log,
  err: (text: string) => void = console.error,
): Promise<number> {
  if (args[0] === 'chat') return runAgentsChat(args.slice(1), out, err);
  if (!args.length || ['help', '--help', '-h'].includes(args[0]!)) { out(HELP); return 0; }
  if (['list', 'show', 'validate', 'versions'].includes(args[0]!)) return cmdAgents(args, out, err);
  if (args[0] === 'apps') return (await import('./agents-apps.js')).runAgentsAppsCli(args.slice(1), out, err);
  if (args[0] === 'bus' && AGENTS_BUS_UNIFIED_VERBS.has(args.find((arg, i) => i > 0 && arg !== '--json') ?? '')) {
    return runAgentsBusUnified(args.slice(1), out, err);
  }
  // The verbs this dispatcher answers itself (edges, mesh status, bus
  // contract, bus channels) take --help/-h anywhere: usage on stdout and
  // exit 0, the same contract the delegated reads keep. Delegated paths
  // returned above keep their own scoped help.
  if (args.includes('--help') || args.includes('-h')) { out(HELP); return 0; }
  const json = args.includes('--json');
  if (args.filter(arg => arg === '--json').length > 1) {
    err(json ? JSON.stringify({ error: 'invalid-argument' }) : HELP);
    return 2;
  }
  let root: string | undefined;
  let frame: string | undefined;
  let agent: string | undefined;
  const rest: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === '--json') continue;
    if (arg === '--agent') {
      const value = args[i + 1];
      if (!value || value.startsWith('--') || agent !== undefined) {
        err(json ? JSON.stringify({ error: 'invalid-argument' }) : HELP);
        return 2;
      }
      agent = value;
      i += 1;
      continue;
    }
    if (arg === '--root') {
      const value = args[i + 1];
      if (!value || !isAbsolute(value) || value.includes('\0')) {
        err(json ? JSON.stringify({ error: 'invalid-argument' }) : HELP);
        return 2;
      }
      root = value;
      i += 1;
      continue;
    }
    if (arg === '--frame') {
      const value = args[i + 1];
      if (!value || value.startsWith('--') || frame !== undefined) {
        err(json ? JSON.stringify({ error: 'invalid-argument' }) : HELP);
        return 2;
      }
      frame = value;
      i += 1;
      continue;
    }
    rest.push(arg);
  }
  // --frame belongs to the mesh read alone on this dispatcher; every other
  // verb here takes no frame, so the flag is refused rather than ignored.
  if (frame !== undefined &&
      !(rest.length === 2 && rest[0] === 'mesh' && rest[1] === 'status' &&
        (BUS_CLIS as readonly string[]).includes(frame))) {
    err(json ? JSON.stringify({ error: 'invalid-argument' }) : HELP);
    return 2;
  }
  // --agent belongs to the mesh read alone on this dispatcher; every other
  // verb here takes no agent filter, so the flag is refused rather than
  // silently ignored — the same rule --frame keeps.
  if (agent !== undefined && !(rest.length === 2 && rest[0] === 'mesh' && rest[1] === 'status')) {
    err(json ? JSON.stringify({ error: 'invalid-argument' }) : HELP);
    return 2;
  }
  if (rest[0] === 'edges') {
    // The agent-namespace alias of `phm fleet edges`: the same argv table,
    // the same parseFleetEdgesQuery validation and the same readFleetEdges
    // projection, so the two reads can never disagree about what a filter
    // keeps. --json/--root/--frame were already claimed by the shared loop
    // above; the rest is the filter argv alone.
    const parsed = parseFleetEdgesArgs(rest.slice(1));
    const query = parsed === null ? null : parseFleetEdgesQuery(parsed.query);
    if (parsed === null || query === null || !query.ok) {
      err(json ? JSON.stringify({ error: 'invalid-argument' }) : HELP);
      return 2;
    }
    const result = readFleetEdges({ ...query.options, ...(root === undefined ? {} : { root }) });
    out(JSON.stringify(sanitizePublicJson(result), null, json ? undefined : 2));
    return result.source === 'unavailable' ? 1 : 0;
  }
  if (rest.length === 2 && rest[0] === 'mesh' && rest[1] === 'status') {
    const { readAgentMesh } = await import('../core/agents/mesh.js');
    const result = readAgentMesh({ ...(root === undefined ? {} : { root }),
      ...(agent === undefined ? {} : { agent }) });
    // A read that cannot complete answers its own status rather than framing,
    // since it holds no observation fields to mark.
    if (result.status !== 'ok') {
      out(json ? JSON.stringify(result) : 'Mesh unavailable: ' + result.status);
      return 1;
    }
    const shown = result.agents.map(row =>
      [row.address, row.lane, row.status, row.lastSeen === null ? 'unknown' : new Date(row.lastSeen).toISOString(),
        row.currentTask ?? '-'].join('  '));
    const lines = [...(shown.length ? shown : ['No known agents.']),
      ...(result.skipped > 0 ? [`Skipped ${result.skipped} damaged bus record${result.skipped === 1 ? '' : 's'}.`] : [])];
    if (frame !== undefined) {
      const framed = frameAgentMesh(frame as BusCli, lines);
      out(json ? JSON.stringify({ ...result, framed }) : framed);
      return 0;
    }
    out(json ? JSON.stringify(result) : lines.join('\n'));
    return 0;
  }
  if (rest[0] === 'bus' && rest[1] === 'channels') {
    if (rest.length === 3 && rest[2] === 'list') {
      const channels = listChannelRegistry(root === undefined ? {} : { root });
      const result = { dryRun: false, channels };
      out(json ? JSON.stringify(result) : channels.map(channel =>
        `${channel.id}: ${channel.adapterRegistered ? 'adapter registered' : 'no adapter registered'}, health ${channel.healthy === 'unknown' ? 'unknown' : channel.healthy ? 'ok' : 'down'}`
      ).join('\n'));
      return 0;
    }
    if (rest.length === 4 && rest[2] === 'test' && CHANNEL_IDS.some(id => id === rest[3])) {
      const result = { id: rest[3], ...(await probeRegisteredChannel(rest[3] as ChannelId, root ? { root } : {})) };
      out(json ? JSON.stringify(result) : `${result.id}: ${result.reason}`);
      // A channel with no registered probe path answers its documented refused
      // verdict at exit 0 like `channels list`; a probe that ran and was
      // refused — kill switch, comms pause, busy or unavailable store — exits
      // 1, the same failure signal `channels slack probe` and the claim verbs
      // keep, so a script gating on $? never reads a dead probe as healthy.
      return result.dryRun === false && result.status !== 'sent' ? 1 : 0;
    }
  }
  if (rest.length !== 2 || rest[0] !== 'bus' || rest[1] !== 'contract' || root !== undefined || args.filter(arg => arg !== '--json').length !== rest.length) {
    err(json ? JSON.stringify({ error: 'invalid-argument' }) : HELP);
    return 2;
  }
  const c = busV2ContractSummary();
  if (json) { out(JSON.stringify(c)); return 0; }
  out([
    `Agent Bus contract ${c.schemaVersion}`,
    `providers:    ${c.providers.join(', ')}`,
    `body kinds:   ${c.bodyKinds.join(', ')}`,
    `work status:  ${c.workStatuses.join(', ')}`,
    `wake kinds:   ${c.wakeKinds.join(', ')}`,
    `claim keys:   ${c.claimKeyForms.join('  ')}`,
    `lease ms:     ${c.claimLeaseMs.min}..${c.claimLeaseMs.max}`,
    'Claims coordinate; they grant no execution authority.',
  ].join('\n'));
  return 0;
}
