import type { MapFilter } from '../core/fleet/map-filter.js';

/** `phm map [--json]`: the whole fleet as one graph. Thin: core/fleet/live-map.ts builds it. `phm map edges`: core/fleet/map-edges.ts. */
export const MAP_USAGE = `Usage: phm map [--json] [--lane <lane>] [--repo <repo>] [--state <running|waiting|done|failed|unknown>]
       phm map edges [--json] [--since <10m|2h|1d|ISO> | --minutes <n>] [--before <10m|2h|1d|ISO|epoch>] [--agent <name|lane>] [--with <name|lane>] [--kind <ask|reply|handoff|status|blocker>] [--priority <P0|P1|P2|P3>] [--job <id>] [--thread <label>] [--channel <name>] [--topic <topic>] [--contains <text>] [--from <name|lane>] [--exclude-from <name|lane>] [--to <name|lane|label>] [--in-reply-to <id>] [--id <id>] [--body-kind <kind>] [--result <reserved|admitted|complete|failed>] [--key <claimKey>] [--repo <owner/name>] [--frame <cli>]
       phm map replay [--json] [--since <6h|90m|1d|ISO>] [--step <5m|1h>]

The whole fleet on one map: the leader, each lane, its running jobs, every
computer and the pools lanes draw on, with who reports to whom, what runs
where, which pool each lane uses and who messaged whom in the last 15 minutes.
--json prints the fleet.live-map.v1 graph (stable ids, stable order), with orgLayout:
the 3D position of every leader, group, lane and job, grouped by who it reports to.
Unknown facts read "unknown" and are listed as notes. Read only.

--lane, --repo and --state narrow the map to the agents (jobs) that match all
of them, plus their lane, computer and pool. Use the word "unknown" to find
agents whose lane or repo nobody reported. With a filter, --json adds
filter {lane,repo,state,matched,total}; no match prints "No agents match these
filters." and exits 0. The desktop and phone maps use the same filter.

map edges lists who messaged whom (default: the last 15 minutes): from agent,
to agent, count, last message time and the first 80 characters of the last
message, with each agent's org role (leader, lane, worker or unknown).
--before keeps only messages received strictly before its cutoff, so --since
and --before read one closed [since, before) window. Every other flag is the
same vocabulary \`phm messages\` parses — --agent with --with keeps only what
those two said to each other; --kind keeps one classified kind; --priority
keeps one envelope band; --job keeps the traffic naming one job; --thread
keeps note/context bodies carrying that v2 thread label; --channel keeps
posts addressed to group:<name>:*; --topic keeps posts addressed to a
well-formed group:<room>:<topic> address carrying that topic, composing
with --channel into one room and one topic; --contains keeps summaries
carrying that text; --from/--exclude-from keep or drop one sender's mail;
--in-reply-to keeps only envelopes citing that id through their own
inReplyTo field; --id keeps only the envelope whose own wire id equals it;
--body-kind keeps only bodies carrying that exact kind discriminator;
--result keeps only work.result receipts whose own outcome strictly equals
reserved, admitted, complete or failed — and --key keeps only the messages
whose body declares a claim key overlapping that v2 claim key, the same
busBodyClaimKeyMatch/claimKeysOverlap verdict every other bus read's key
filter applies — and --repo keeps only the messages whose body provably
scopes to that one owner/name repo, the same busBodyRepoMatch verdict and
busWorkFeedRepoKey normalization every other bus read's repo filter
applies — with the same matching rules and
identity resolution \`phm messages --help\` describes, so the lines answer
the same filtered question every other bus read does.
--frame <cli> prints the same read as one bounded block marked untrusted
under BEGIN/END UNTRUSTED AGENT BUS TIMELINE markers — the same frame
\`phm messages --frame\` produces, since the edge lines carry the same
agent-authored summaries — with --json carrying it as framed beside the
full fleet.map-edges.v1 projection and the cut stated when the 32 KiB
bound clips the page; an unreadable bus frames its own unknown line,
never an invented edge list.
--json prints fleet.map-edges.v1. Exit 0 read, 1 bus unreadable, 2 bad usage.

map replay shows the fleet as it was, one frame per step (default: the last 6
hours, every 5 minutes): which jobs were running, launches, PRs opened, merges
and message lines. History nobody recorded reads "unknown", never an empty
fleet. --json prints fleet.map-replay.v1. The desktop Map pane has the same
frames on its time slider. Exit 0 read, 1 jobs and messages both unreadable,
2 bad usage.`;

/** The `phm messages` filter flags `map edges` forwards to the shared parser — dashed flag to query key. */
const MAP_EDGE_FILTER_FLAGS: Record<string, string> = {
  '--agent': 'agent', '--with': 'with', '--kind': 'kind', '--priority': 'priority',
  '--job': 'job', '--thread': 'thread', '--channel': 'channel', '--topic': 'topic', '--contains': 'contains',
  '--from': 'from', '--exclude-from': 'excludeFrom', '--to': 'to',
  '--in-reply-to': 'inReplyTo', '--id': 'id', '--body-kind': 'bodyKind', '--result': 'result', '--key': 'key', '--repo': 'repo',
};

async function cmdMapEdges(args: string[]): Promise<number> {
  const { parseAgentMessagesQuery, parseSince } = await import('../core/fleet/agent-messages.js');
  let json = false, since: string | undefined, minutes: string | undefined, before: string | undefined, frame: string | undefined;
  const filters: Record<string, string> = {};
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--json' && !json) json = true;
    else if (args[i] === '--frame' && frame === undefined && args[i + 1] !== undefined && !args[i + 1]!.startsWith('--')) frame = args[++i];
    else if (args[i] === '--since' && since === undefined && args[i + 1] !== undefined) since = args[++i];
    else if (args[i] === '--minutes' && minutes === undefined && args[i + 1] !== undefined) {
      const value = args[++i]!;
      if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) <= 0) {
        console.error('--minutes takes a positive safe integer.'); return 2;
      }
      minutes = value;
    }
    else if (args[i] === '--before' && before === undefined && args[i + 1] !== undefined) {
      const value = args[++i]!;
      if (parseSince(value) === null) { console.error('--before takes 10m, 2h, 1d, epoch ms or an ISO time.'); return 2; }
      before = value;
    }
    else {
      const key = MAP_EDGE_FILTER_FLAGS[args[i]!], value = args[i + 1];
      if (key === undefined || filters[key] !== undefined || value === undefined || value.startsWith('--')) {
        console.error(MAP_USAGE); return 2;
      }
      filters[key] = value; i++;
    }
  }
  if (since !== undefined && minutes !== undefined) { console.error('--since and --minutes both set the start of the window, so use only one. Fix: drop one, e.g. `phm map edges --minutes 30` or `phm map edges --since 2h`.'); return 2; }
  const parsed = parseAgentMessagesQuery(filters);
  if (!parsed.ok) { console.error(parsed.error); return 2; }
  const { formatMapEdgesText, readMapEdges } = await import('../core/fleet/map-edges.js');
  const { getBusCliAdapter, frameAgentMessages } = await import('../core/agents/bus-cli-adapters.js');
  const adapter = frame === undefined ? undefined : getBusCliAdapter(frame);
  if (frame !== undefined && adapter === undefined) { console.error(MAP_USAGE); return 2; }
  const result = readMapEdges(minutes === undefined ? since : `${minutes}m`, { before, filters: parsed.query });
  if (!result) { console.error('--since takes 10m, 2h, 1d, epoch ms or an ISO time.'); return 2; }
  if (adapter !== undefined) {
    const framed = frameAgentMessages(adapter.cli, formatMapEdgesText(result).split('\n'));
    console.log(json ? JSON.stringify({ ...result, framed }, null, 2) : framed);
  } else {
    console.log(json ? JSON.stringify(result, null, 2) : formatMapEdgesText(result));
  }
  return result.source === 'unavailable' ? 1 : 0;
}

async function cmdMapReplay(args: string[]): Promise<number> {
  let json = false, since: string | undefined, step: string | undefined;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--json' && !json) json = true;
    else if (args[i] === '--since' && since === undefined && args[i + 1] !== undefined) since = args[++i];
    else if (args[i] === '--step' && step === undefined && args[i + 1] !== undefined) step = args[++i];
    else { console.error(MAP_USAGE); return 2; }
  }
  const { formatMapReplayText } = await import('../core/fleet/map-replay.js');
  const { readMapReplay } = await import('../core/fleet/map-replay-build.js');
  const read = await readMapReplay(since, step);
  if (!read.ok) { console.error(read.error); return 2; }
  console.log(json ? JSON.stringify(read.replay, null, 2) : formatMapReplayText(read.replay));
  return read.replay.sources.jobs === 'unknown' && read.replay.sources.messages === 'unavailable' ? 1 : 0;
}

export async function cmdMap(args: string[]): Promise<number> {
  if (args.some(arg => arg === '--help' || arg === '-h')) { console.log(MAP_USAGE); return 0; }
  if (args[0] === 'edges') return cmdMapEdges(args.slice(1));
  if (args[0] === 'replay') return cmdMapReplay(args.slice(1));
  const filter: MapFilter = {};
  let json = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!, value = args[i + 1];
    if (arg === '--json' && !json) json = true;
    else if ((arg === '--lane' || arg === '--repo' || arg === '--state') && filter[arg.slice(2) as 'lane'] === undefined && value !== undefined) {
      (filter as Record<string, string>)[arg.slice(2)] = value; i++;
    } else { console.error(MAP_USAGE); return 2; }
  }
  const { filterLiveMap, mapFilterError } = await import('../core/fleet/map-filter.js');
  const bad = mapFilterError(filter);
  if (bad) { console.error(bad); return 2; }
  const [{ readFleetLiveMap }, { renderFleetLiveMapText }] = await Promise.all([
    import('../core/verse/fleet-live-map-api.js'), import('../core/fleet/live-map.js')]);
  const map = filterLiveMap(await readFleetLiveMap(), filter);
  console.log(json ? JSON.stringify(map, null, 2) : renderFleetLiveMapText(map));
  return 0;
}
