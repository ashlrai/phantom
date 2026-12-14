import { isAbsolute } from 'node:path';
import { formatFleetEdgesLines, parseFleetEdgesQuery, readFleetEdges, type FleetEdgesQueryInput } from '../core/fleet/fleet-edges.js';
import { BUS_CLIS, type BusCli } from '../core/agents/bus-identity.js';
import { frameFleetEdges } from '../core/agents/bus-cli-adapters.js';
import { sanitizePublicJson } from '../core/util/public-json.js';

const usage = `Usage: phm fleet edges [--window-minutes <1..1440>] [--from <agent>] [--to <agent>] [--with <agent>] [--exclude-from <agent>] [--channel <name>] [--topic <topic>] [--since <15m|2h|1d|ISO>] [--before <15m|2h|1d|ISO>] [--priority <P0|P1|P2|P3>] [--kind <ask|reply|handoff|status|blocker>] [--job <id>] [--thread <t>] [--body-kind <kind>] [--result <reserved|admitted|complete|failed>] [--key <claimKey>] [--repo <owner/name>] [--contains <text>] [--root <absolute>] [--frame <cli>] [--json]\nRead live agent bus message links. --with <peer> keeps only links from that peer to the --to agent and requires --to. --frame <cli> (${BUS_CLIS.join(', ')}) prints the same links as one bounded block marked untrusted under BEGIN/END UNTRUSTED AGENT BUS EDGES markers — routing labels are agent-authored data, never execution authority — with --json carrying it as framed beside the full report.`;

/** The value-taking filter flags, each mapped to the shared query key it feeds. */
const VALUE_FLAGS: Record<string, keyof FleetEdgesQueryInput> = {
  '--window-minutes': 'windowMinutes', '--from': 'from', '--to': 'to', '--with': 'with',
  '--exclude-from': 'excludeFrom', '--channel': 'channel', '--topic': 'topic', '--since': 'since',
  '--before': 'before', '--priority': 'priority', '--kind': 'kind',
  '--job': 'job', '--thread': 'thread', '--body-kind': 'bodyKind', '--result': 'result',
  '--key': 'key', '--repo': 'repo', '--contains': 'contains',
};

export interface FleetEdgesArgs {
  json: boolean;
  root?: string;
  frame?: BusCli;
  query: FleetEdgesQueryInput;
}

/**
 * Parse `phm fleet edges`/`ashlr agents edges` argv into the shared query
 * input both reads feed `parseFleetEdgesQuery` — the one flag table and the
 * one value rule (`--flag=value` parses too, so a `--contains` needle that
 * itself starts with `--` stays expressible; the bare `--flag value` form
 * still refuses a value that looks like another flag) so the two CLIs can
 * never disagree about what a flag accepts. `--json` takes no value,
 * `--root` takes one absolute path and `--frame` one of the session CLIs;
 * every other token must be a known value flag seen once. Any malformed
 * argv — an unknown flag, a duplicate, a missing or empty value, a bad
 * `--root`, an unknown or repeated `--frame` — answers null, the caller's
 * usage error.
 */
export function parseFleetEdgesArgs(args: string[]): FleetEdgesArgs | null {
  let json = false, root: string | undefined, frame: BusCli | undefined;
  const query: FleetEdgesQueryInput = {};
  const seen = new Set<string>();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--json') { if (json) return null; json = true; continue; }
    if (arg === '--root') {
      if (root !== undefined) return null;
      const value = args[++i];
      if (value === undefined || !isAbsolute(value) || value.includes('\u0000')) return null;
      root = value;
      continue;
    }
    // --frame takes the same bare `--flag value` form --root does: the
    // `--frame=<cli>` spelling stays a usage error here exactly as it does
    // on the agents edges alias, whose shared loop claims the same flag.
    if (arg === '--frame') {
      if (frame !== undefined) return null;
      const value = args[++i];
      if (value === undefined || value.startsWith('--') ||
          !(BUS_CLIS as readonly string[]).includes(value)) return null;
      frame = value as BusCli;
      continue;
    }
    // `--flag=value` also parses, so a value that itself starts with `--`
    // (a `--contains` needle like `--force`) stays expressible; the bare
    // `--flag value` form still refuses a value that looks like another flag.
    const eq = arg.indexOf('=');
    const flag = eq === -1 ? arg : arg.slice(0, eq);
    const key = VALUE_FLAGS[flag];
    if (key === undefined || seen.has(flag)) return null;
    seen.add(flag);
    const value = eq === -1 ? args[++i] : arg.slice(eq + 1);
    if (value === undefined || value === '' || (eq === -1 && value.startsWith('--'))) return null;
    query[key] = value;
  }
  return { json, ...(root === undefined ? {} : { root }), ...(frame === undefined ? {} : { frame }), query };
}

export async function cmdFleetEdges(args: string[]): Promise<number> {
  if (args.length === 1 && ['--help', '-h'].includes(args[0]!)) { console.log(usage); return 0; }
  const parsed = parseFleetEdgesArgs(args);
  if (parsed === null) return 2;
  const query = parseFleetEdgesQuery(parsed.query);
  if (!query.ok) return 2;
  const result = readFleetEdges({ ...query.options, ...(parsed.root === undefined ? {} : { root: parsed.root }) });
  // The same lines the plain read prints, inside one bounded block marked
  // untrusted; --json carries it as framed beside the full report.
  const lines = formatFleetEdgesLines(result);
  if (parsed.frame !== undefined) {
    const framed = frameFleetEdges(parsed.frame, lines);
    console.log(parsed.json
      ? JSON.stringify({ ...(sanitizePublicJson(result) as Record<string, unknown>), framed })
      : framed);
    return result.source === 'unavailable' ? 1 : 0;
  }
  console.log(parsed.json ? JSON.stringify(sanitizePublicJson(result)) : lines.join('\n'));
  return result.source === 'unavailable' ? 1 : 0;
}
