/** Read-only agent mesh read — the same readAgentMesh projection agents mesh status, the fleet_agent_mesh and ashlr_agent_bus_mesh MCP tools and agentnet peers mesh serve: one row per registered identity with its direct address, lane, last-seen stamp and current-task observation, unknown fields staying unknown and a damaged retained row skipped and counted, never an invented roster; --root retargets the bus store the read scans, --frame prints the same lines as one bounded untrusted block under the shared AGENT BUS MESH markers and --json carries it as framed beside the full read; writes nothing — observations keep publishing through their own sources and routing labels grant no authority. */
import { isAbsolute } from 'node:path';
import { BUS_CLIS, type BusCli } from '../core/agents/bus-identity.js';
import { frameAgentMesh } from '../core/agents/bus-cli-adapters.js';
import { formatAgentMeshLines, readAgentMesh } from '../core/agents/mesh.js';
import type { BusInboxOptions } from '../core/fleet/bus-inbox.js';

const usage = `Usage: ashlr fleet mesh [--root <abs>] [--frame <cli>] [--json]
Read-only flat agent mesh — the same readAgentMesh projection
phm agents mesh status, the fleet_agent_mesh and ashlr_agent_bus_mesh MCP
tools and phm agentnet peers mesh serve, so the surfaces can never
disagree: one row per registered identity with its direct agent:<handle>
address, lane, last-seen stamp and current-task observation. Unknown
providers and unobserved timestamps stay null/unknown, a stale
observation reports offline or unknown rather than guessed live, and a
damaged retained row is skipped and counted in skipped, never failed
whole. Observations are published data, never authentication or
execution authority. --root <absolute> retargets the bus store root the
read scans (the default store without it); --frame <cli> prints the same
lines as one bounded block marked untrusted under BEGIN/END UNTRUSTED
AGENT BUS MESH markers with --json carrying it as framed beside the
full read; a read that cannot complete answers its own status and
frames nothing. The verb writes nothing — observations keep publishing
through their own sources and routing labels grant no authority. Exit 0
read, 1 store unavailable, 2 usage.`;

/** The value flags the read accepts — every other token is a usage error. */
const VALUE_FLAGS = new Set(['--root', '--frame']);

export interface FleetMeshDeps {
  /** Bus store root override — the same scratch seam `readAgentMesh`'s `root` keeps; `--root` wins when both are set. */
  root?: string;
  /** Frozen read clock for tests — `readAgentMesh`'s `now` option. */
  now?: () => number;
}

export async function cmdFleetMesh(args: string[], deps: FleetMeshDeps = {}): Promise<number> {
  // --help/-h anywhere prints usage on stdout and exits 0 — the same
  // pre-scan every fleet read runs.
  if (args.includes('--help') || args.includes('-h')) { console.log(usage); return 0; }
  // --json answers the standard read-only command envelope on stdout —
  // {schemaVersion, command, readOnly, error:{code,message,fix}} — the same
  // refusal shape fleet owner-pair and the fleet-read verbs print, read off
  // raw argv since the failing token can precede the flag; stderr keeps the
  // prose usage and exit stays 2.
  const invalid = (): number => {
    if (args.includes('--json')) console.log(JSON.stringify({ schemaVersion: 1, command: 'mesh', readOnly: true,
      error: { code: 'usage', message: usage.split('\n')[0], fix: 'Run: phm fleet mesh --help' } }));
    console.error(usage); return 2;
  };
  let json = false;
  const raw = new Map<string, string>();
  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (token === '--json') {
      if (json) return invalid();
      json = true;
      continue;
    }
    if (!token.startsWith('-')) return invalid();
    const equal = token.indexOf('=');
    const flag = equal > 0 ? token.slice(0, equal) : token;
    if (!VALUE_FLAGS.has(flag) || raw.has(flag)) return invalid();
    let value: string;
    if (equal > 0) value = token.slice(equal + 1);
    else {
      const next = args[++i];
      if (next === undefined || next.startsWith('--')) return invalid();
      value = next;
    }
    raw.set(flag, value);
  }
  const root = raw.get('--root');
  if (root !== undefined && (!isAbsolute(root) || root.includes('\0'))) return invalid();
  const frame = raw.get('--frame');
  if (frame !== undefined && !(BUS_CLIS as readonly string[]).includes(frame)) return invalid();
  const options: BusInboxOptions = {
    ...(root === undefined && deps.root === undefined ? {} : { root: root ?? deps.root }),
    ...(deps.now === undefined ? {} : { now: deps.now }),
  };
  const result = readAgentMesh(options);
  // A read that cannot complete answers its own status rather than framing,
  // since it holds no observation fields to mark — the same verdict
  // `agents mesh status` prints.
  if (result.status !== 'ok') {
    if (json) console.log(JSON.stringify(result));
    else console.log(`Mesh unavailable: ${result.status}`);
    return 1;
  }
  const lines = formatAgentMeshLines(result);
  const framed = frame === undefined ? undefined : frameAgentMesh(frame as BusCli, lines);
  if (json) console.log(JSON.stringify(framed === undefined ? result : { ...result, framed }));
  else if (framed !== undefined) console.log(framed);
  else console.log(lines.join('\n'));
  return 0;
}
