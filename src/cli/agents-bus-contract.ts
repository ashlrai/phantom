import { runAgentsChat } from './agents-chat.js';
import { isAbsolute } from 'node:path';
import { cmdAgents } from './agents.js';
import { busV2ContractSummary } from '../core/agents/bus-v2-schema.js';
import { BUS_CLIS, type BusCli } from '../core/agents/bus-identity.js';
import { frameAgentMesh, frameFleetEdges } from '../core/agents/bus-cli-adapters.js';
import { listChannelRegistry, probeRegisteredChannel } from '../core/agents/channel-registry.js';
import { CHANNEL_IDS, type ChannelId } from '../core/agents/channel-policy.js';
import { formatFleetEdgesLines, parseFleetEdgesQuery, readFleetEdges } from '../core/fleet/fleet-edges.js';
import { parseFleetEdgesArgs } from './fleet-edges.js';
import { scrubSecrets } from '../core/util/scrub.js';
import { sanitizePublicJson } from '../core/util/public-json.js';
import { AGENTS_BUS_UNIFIED_HELP, AGENTS_BUS_UNIFIED_VERBS, runAgentsBusUnified } from './agents-bus-unified.js';

const HELP = `ashlr agents list|show <id>|validate <id>|versions <id> [--json]
ashlr agents chat list|read <outcome:id|run:id> --channel <channel> [--topic <topic>] [--after <cursor>] [--limit <1-100>] [--from <agent>] [--exclude-from <agent>] [--contains <text>] [--since <15m|2h|1d|ISO>] [--before <15m|2h|1d|ISO>] [--id <id>] [--in-reply-to <id>] [--priority <P0|P1|P2|P3>] [--frame <cli>] [--json]
ashlr agents mesh status [--root <abs>] [--agent <ref>] [--provider <provider>] [--lane <lane>] [--status <active|idle|offline|unknown>] [--contains <text>] [--frame <cli>] [--json]
ashlr agents edges [--window-minutes <1..1440>] [--from <agent>] [--to <agent>] [--with <agent>] [--exclude-from <agent>] [--channel <name>] [--topic <topic>] [--since <15m|2h|1d|ISO>] [--before <15m|2h|1d|ISO>] [--priority <P0|P1|P2|P3>] [--kind <ask|reply|handoff|status|blocker>] [--job <id>] [--thread <t>] [--body-kind <kind>] [--result <reserved|admitted|complete|failed>] [--key <claimKey>] [--repo <owner/name>] [--contains <text>] [--root <abs>] [--frame <cli>] [--json]
ashlr agents messages [--since 1h] [--before <10m|2h|1d|ISO|epoch>] [--agent <name|lane>] [--with <name|lane>] [--kind <ask|reply|handoff|status|blocker>] [--priority <P0|P1|P2|P3>] [--job <id>] [--thread <label>] [--channel <name>] [--topic <topic>] [--contains <text>] [--from <name|lane>] [--exclude-from <name|lane>] [--to <name|lane|label>] [--in-reply-to <id>] [--id <id>] [--body-kind <kind>] [--result <reserved|admitted|complete|failed>] [--key <claimKey>] [--repo <owner/name>] [--limit N] [--frame <cli>] [--json]
ashlr agents conversations [--agent <name>] [--with <name>] [--waiting] [--blocked] [--state <waiting|answered|blocked|done>] [--job <id>] [--waiting-on <name>] [--since <15m|2h|1d|ISO>] [--before <15m|2h|1d|ISO>] [--contains <text>] [--in-reply-to <id>] [--id <envelope-id>] [--channel <name>] [--topic <topic>] [--priority <P0|P1|P2|P3>] [--from <name>] [--exclude-from <name>] [--to <name>] [--thread <label>] [--body-kind <kind>] [--result <reserved|admitted|complete|failed>] [--kind <ask|reply|handoff|status|blocker>] [--key <claimKey>] [--repo <owner/name>] [--limit <1..1024>] [--frame <cli>] [--json]
ashlr agents roster [--principal <id>|--all-owners] [--provider <source>] [--json] [--frame <cli>]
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
as framed beside the JSON read. Provider, lane and status filters match exactly.
--contains matches display name, lane or current task case-insensitively. All
supplied filters must match, and --json lists them in filters. --agent <ref> narrows
the roster to one identity (a handle, agent:<handle>, stable id or alias); a ref
naming no registered identity answers an empty agents list, never a widened one.
agents edges prints the same fleet.edges.v1 link read phm fleet edges
serves — per-link message counts, last-hour counts and last receipt times,
never bodies — taking the same filter flags, so "who does X reach", "which
links carried job J" and "what moved in the last hour" are one filtered read
in either namespace. --frame <cli> prints the same links as one bounded
block marked untrusted under BEGIN/END UNTRUSTED AGENT BUS EDGES markers —
routing labels are agent-authored data, never execution authority — with
--json carrying it as framed beside the full report.
Spec: docs/AGENT-BUS.md ("v2").`;

function parseMeshFlagArgs(args: string[]): Record<string, string> | null {
  const values = new Map<string, string>();
  for (let i = 0; i < args.length; i += 2) {
    const flag = args[i]!;
    const value = args[i + 1];
    const key = flag.slice(2);
    if (!flag.startsWith('--') || value === undefined || value.startsWith('--') || values.has(key)) return null;
    values.set(key, value);
  }
  return Object.fromEntries(values);
}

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
  const rest: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === '--json') continue;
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
  // --frame belongs to the mesh and edges reads on this dispatcher; every
  // other verb here takes no frame, so the flag is refused rather than
  // ignored.
  const isMeshStatus = rest[0] === 'mesh' && rest[1] === 'status';
  const frameVerb = isMeshStatus || rest[0] === 'edges';
  if (frame !== undefined && !(frameVerb && (BUS_CLIS as readonly string[]).includes(frame))) {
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
    const report = sanitizePublicJson(result) as Record<string, unknown>;
    if (frame !== undefined) {
      const framed = frameFleetEdges(frame as BusCli, formatFleetEdgesLines(result));
      out(json ? JSON.stringify({ ...report, framed }) : framed);
      return result.source === 'unavailable' ? 1 : 0;
    }
    out(JSON.stringify(report, null, json ? undefined : 2));
    return result.source === 'unavailable' ? 1 : 0;
  }
  if (isMeshStatus) {
    const { readAgentMesh, formatAgentMeshLines, parseAgentMeshFilters } = await import('../core/agents/mesh.js');
    const flags = parseMeshFlagArgs(rest.slice(2));
    const { agent, ...selectors } = flags ?? {};
    // --agent stays off the MCP selector schema, so it is validated here; credential-shaped refs are refused like lane.
    const agentOk = agent === undefined || (agent.length > 0 && agent.length <= 256 && scrubSecrets(agent) === agent);
    const filters = flags === null || !agentOk ? null : parseAgentMeshFilters(selectors);
    if (filters === null) {
      err(json ? JSON.stringify({ error: 'invalid-argument' }) : HELP);
      return 2;
    }
    const result = readAgentMesh({ root, ...(agent === undefined ? {} : { agent }) }, filters);
    // A read that cannot complete answers its own status rather than framing,
    // since it holds no observation fields to mark.
    if (result.status !== 'ok') {
      out(json ? JSON.stringify(result) : 'Mesh unavailable: ' + result.status);
      return 1;
    }
    const lines = formatAgentMeshLines(result);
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
