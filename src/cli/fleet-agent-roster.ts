/**
 * `ashlr fleet agent-roster` — the unified live session roster on the fleet
 * surface: the same `collectAgentRoster`/`selectAgentRoster` projection
 * `phm agents roster`, the isolated fleet server's `fleet_agent_roster` and
 * the native gateway's `phm_agent_roster` serve, so the surfaces can never
 * disagree. One probe per source — Phantom's live workers, Devin cloud, the
 * Devin Desktop/CLI roster file, Codex, Claude, Cursor, Grok, Ollama and
 * oMLX — each bounded by a short timeout and joined to the live
 * coordination-claim leases and mesh members a session's claims and
 * presence come from; a probe that times out, is missing or returns an
 * unrecognized shape degrades only its own source to `unknown` with its
 * reason, never an invented empty or populated list, and session titles,
 * ownership, urls and blockers stay scrubbed inside the projection.
 *
 * The identical selector grammar `phm agents roster` parses:
 * `--principal <id>` keeps the detailed local view or, for an owner
 * principal, the four-field reduced view (qualified handle, kind, coarse
 * status, floored last-seen), `--all-owners` projects every session and
 * member row the same way, `--provider <source>` narrows the probed
 * session lists to one roster source while every source health report
 * and the provider-agnostic members and claims rollup stay whole, and
 * `--frame <cli>` is exclusive of the principal selectors — it prints
 * the same formatted roster as one bounded
 * untrusted block under the shared AGENT ROSTER markers with `--json`
 * carrying it as `framed` beside the full read. `--root <absolute>`
 * retargets the two store reads the projection joins — the
 * coordination-claim table through `readRosterClaims` and the mesh
 * members through `readAgentMesh` — while every live provider probe (the
 * process table, the Devin cloud API and roster file, the agent CLIs and
 * the loopback model servers) always observes the live host and takes no
 * root, the same server-owned boundary the MCP tools keep. A roster read
 * that cannot complete answers `unavailable: agent-roster-unreadable`, a
 * projection that fails `validateAgentRoster` answers `invalid-roster`
 * with its field code — never an invented roster. Read-only: the verb
 * probes and joins, it writes nothing — claims keep their own lifecycle
 * and routing labels grant no identity, presence or execution authority.
 */
import { isAbsolute } from 'node:path';
import { terminalColor } from '../core/brand/registry.js';
import { BUS_CLIS, type BusCli } from '../core/agents/bus-identity.js';
import { frameAgentRoster } from '../core/agents/bus-cli-adapters.js';
import { readAgentMesh } from '../core/agents/mesh.js';
import {
  collectAgentRoster,
  formatAgentRoster,
  parseRosterViewOptions,
  readRosterClaims,
  scopeAgentRosterProvider,
  selectAgentRoster,
  validateAgentRoster,
  type AgentRoster,
  type AgentRosterDeps,
} from '../core/fleet/agent-roster.js';

const usage = `Usage: ashlr fleet agent-roster [--principal <id> | --all-owners] [--provider <source>] [--root <abs>] [--frame <cli>] [--json] [--help]
The fleet spelling of \`phm agents roster\` and the \`fleet_agent_roster\` /
\`phm_agent_roster\` MCP tools — the same agent-roster.v1 projection, so
the surfaces can never disagree: one bounded probe per source (phantom,
devin-cloud, devin-desktop, codex, claude, cursor, grok, ollama, omlx)
joined to the live coordination claims and mesh members; a probe that
times out, is missing or is unrecognized reports its own source
unknown — never an invented session. --principal <id> keeps the
detailed local view, or with an owner principal the four-field reduced
view (qualified handle, kind, coarse status, floored last-seen);
--all-owners projects every row the same way; the two selectors are
mutually exclusive. --provider <source> narrows the probed session
lists to one source (phantom, devin-cloud, devin-desktop, codex,
claude, cursor, grok, ollama or omlx); an unknown name is a usage
error, and source health, mesh members and the claims rollup stay
whole. --frame <cli> (${BUS_CLIS.join(', ')}) is
exclusive of the principal selectors — it prints the same formatted roster as one bounded
block marked untrusted under BEGIN/END UNTRUSTED AGENT ROSTER markers
with --json carrying it as framed beside the full read. --root
<absolute> retargets only the store reads — the coordination-claim
table and the mesh registry/bus store; the live provider probes always
observe the live host. Exit 0 read, 1 unavailable or invalid-roster,
2 usage.`;

/** The value flags the read accepts — every other token is a usage error. */
const VALUE_FLAGS = new Set(['--root', '--principal', '--frame', '--provider']);

export interface FleetAgentRosterDeps extends AgentRosterDeps {
  /** Bus-store root retarget for the claims and mesh reads `--root` carries — the same scratch seam the other fleet reads keep; `--root` wins when both are set. Live provider probes never take it. */
  root?: string;
}

export async function cmdFleetAgentRoster(args: string[], deps: FleetAgentRosterDeps = {}): Promise<number> {
  // --help/-h anywhere prints usage on stdout and exits 0 — the same
  // pre-scan every fleet read runs.
  if (args.includes('--help') || args.includes('-h')) { console.log(usage); return 0; }
  // --json answers the standard read-only command envelope on stdout —
  // {schemaVersion, command, readOnly, error:{code,message,fix}} — the same
  // refusal shape fleet mesh and the fleet-read verbs print, read off
  // raw argv since the failing token can precede the flag; stderr keeps
  // the prose usage and exit stays 2.
  const invalid = (): number => {
    if (args.includes('--json')) console.log(JSON.stringify({ schemaVersion: 1, command: 'agent-roster', readOnly: true,
      error: { code: 'usage', message: usage.split('\n')[0], fix: 'Run: phm fleet agent-roster --help' } }));
    console.error(usage); return 2;
  };
  let json = false;
  let allOwners = false;
  const raw = new Map<string, string>();
  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (token === '--json') {
      if (json) return invalid();
      json = true;
      continue;
    }
    if (token === '--all-owners') {
      if (allOwners) return invalid();
      allOwners = true;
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
    if (value === '') return invalid();
    raw.set(flag, value);
  }
  const root = raw.get('--root') ?? deps.root;
  if (root !== undefined && (!isAbsolute(root) || root.includes('\0'))) return invalid();
  const frame = raw.get('--frame');
  if (frame !== undefined && !(BUS_CLIS as readonly string[]).includes(frame)) return invalid();
  const principal = raw.get('--principal');
  const provider = raw.get('--provider');
  // --frame is exclusive of the principal selectors — the same grammar
  // `phm agents roster` keeps. --provider composes with the frame and
  // with the principal selectors; it only narrows probed sessions.
  if (frame !== undefined && (allOwners || principal !== undefined)) return invalid();
  if (allOwners && principal !== undefined) return invalid();
  const input = {
    ...(allOwners ? { allOwners: true } : principal !== undefined ? { principal } : {}),
    ...(provider !== undefined ? { provider } : {}),
  };
  const options = parseRosterViewOptions(input);
  if (!options) return invalid();
  const now = deps.now ?? Date.now;
  // --root retargets exactly the two store reads the projection joins:
  // the coordination-claim table and the mesh members. Every live probe
  // dep passes through untouched — they observe the host, never a root.
  const rosterDeps: AgentRosterDeps = {
    ...deps,
    now,
    readClaims: deps.readClaims ?? (() => readRosterClaims(now(), root)),
    readMesh: deps.readMesh ?? ((meshOptions) => readAgentMesh({ ...(meshOptions ?? {}), ...(root === undefined ? {} : { root }) })),
  };
  let roster: AgentRoster;
  try {
    roster = await collectAgentRoster(rosterDeps);
  } catch {
    // A roster read that cannot complete answers its own status — the same
    // verdict the MCP adapter reports — never an invented empty roster.
    if (json) console.log(JSON.stringify({ status: 'unavailable', reason: 'agent-roster-unreadable' }));
    else console.log('Agent roster unavailable: agent-roster-unreadable');
    return 1;
  }
  const problem = validateAgentRoster(roster);
  if (problem) {
    if (json) console.log(JSON.stringify({ error: 'invalid-roster', field: problem }));
    else console.log(problem);
    return 1;
  }
  if (frame !== undefined) {
    // The framed block renders the same roster without terminal color so
    // the untrusted-data block stays byte-identical for every CLI.
    // --provider narrows probed sessions the same way the plain read does.
    const shown = scopeAgentRosterProvider(roster, options.provider);
    const framed = frameAgentRoster(frame as BusCli, formatAgentRoster(shown).split('\n'));
    if (json) console.log(JSON.stringify({ ...shown, framed }));
    else console.log(framed);
    return 0;
  }
  const view = selectAgentRoster(roster, options);
  console.log(json ? JSON.stringify(view) : Array.isArray(view)
    ? view.map(row => `${row.qualifiedHandle ? JSON.stringify(row.qualifiedHandle) : 'unverified'}  ${row.kind}  ${row.status}  ${row.lastSeen ?? 'unknown'}`).join('\n')
    : formatAgentRoster(view, { color: terminalColor() }));
  return 0;
}
