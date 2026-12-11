import { isAbsolute } from 'node:path';
import { parseFleetEdgesQuery, readFleetEdges, type FleetEdgesQueryInput } from '../core/fleet/fleet-edges.js';
import { sanitizePublicJson } from '../core/util/public-json.js';

const usage = 'Usage: phm fleet edges [--window-minutes <1..1440>] [--from <agent>] [--to <agent>] [--with <agent>] [--exclude-from <agent>] [--channel <name>] [--topic <topic>] [--since <15m|2h|1d|ISO>] [--before <15m|2h|1d|ISO>] [--priority <P0|P1|P2|P3>] [--kind <ask|reply|handoff|status|blocker>] [--job <id>] [--thread <t>] [--body-kind <kind>] [--result <reserved|admitted|complete|failed>] [--key <claimKey>] [--repo <owner/name>] [--contains <text>] [--root <absolute>] [--json]\nRead live agent bus message links. --with <peer> keeps only links from that peer to the --to agent and requires --to.';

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
  query: FleetEdgesQueryInput;
}

/**
 * Parse `phm fleet edges`/`ashlr agents edges` argv into the shared query
 * input both reads feed `parseFleetEdgesQuery` — the one flag table and the
 * one value rule (`--flag=value` parses too, so a `--contains` needle that
 * itself starts with `--` stays expressible; the bare `--flag value` form
 * still refuses a value that looks like another flag) so the two CLIs can
 * never disagree about what a flag accepts. `--json` takes no value and
 * `--root` takes one absolute path; every other token must be a known
 * value flag seen once. Any malformed argv — an unknown flag, a duplicate,
 * a missing or empty value, a bad `--root` — answers null, the caller's
 * usage error.
 */
export function parseFleetEdgesArgs(args: string[]): FleetEdgesArgs | null {
  let json = false, root: string | undefined;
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
  return { json, ...(root === undefined ? {} : { root }), query };
}

export async function cmdFleetEdges(args: string[]): Promise<number> {
  if (args.length === 1 && ['--help', '-h'].includes(args[0]!)) { console.log(usage); return 0; }
  const parsed = parseFleetEdgesArgs(args);
  if (parsed === null) return 2;
  const query = parseFleetEdgesQuery(parsed.query);
  if (!query.ok) return 2;
  const result = readFleetEdges({ ...query.options, ...(parsed.root === undefined ? {} : { root: parsed.root }) });
  console.log(parsed.json ? JSON.stringify(sanitizePublicJson(result))
    : result.edges === null ? 'Agent message links unknown.'
    : [...result.edges.map(edge => `${String(sanitizePublicJson(edge.from.address))} → ${String(sanitizePublicJson(edge.to.address))}: ${edge.messages}`),
      ...(result.edges.length === 0 ? ['No live agent messages.'] : []),
      ...(result.skipped > 0 ? [`Skipped ${result.skipped} damaged bus record${result.skipped === 1 ? '' : 's'}.`] : [])].join('\n'));
  return result.source === 'unavailable' ? 1 : 0;
}
