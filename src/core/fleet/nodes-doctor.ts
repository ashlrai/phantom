/**
 * core/fleet/nodes-doctor.ts: `phm nodes doctor`, a read-only readiness check
 * for each joined computer. It answers "what is this computer missing before it
 * can take jobs?": reachable, whether a Phantom session is live there, which
 * lane CLIs are installed and signed in, which ashlrai repo clones exist and
 * free disk. Every gap is one plain fix line.
 *
 * It extends the nodes view (reachability, registry) and adds no registry.
 * Lane facts come from a `NodeProbe` adapter that may only run each CLI's own
 * `--version` / status command by exit code. Credential files are never read.
 * The shipped remote adapter is a stub: `phm node rpc` serves pool calls only,
 * so for a remote computer the doctor falls back to what that computer
 * advertised in its heartbeat and says "unknown" (with a reason) for the rest.
 *
 * The checked lane set is per node: the fleet's five standard lanes plus every
 * community agent-CLI cap the node advertises (`--caps aider`, `goose`, ...),
 * so a community node's lanes are examined instead of ignored.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, statfsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { binaryCandidates, COMMUNITY_CLI_CANDIDATES, executableFile } from '../drive/nodes/provider-binary.js';
import { UNKNOWN } from './runtime-identity.js';
import { capServesLane, readNodesRegistry, readNodesView, registryDiskFree, type NodeRow, type NodesViewDeps } from './nodes-view.js';

export const NODES_DOCTOR_SCHEMA = 'phantom.nodes-doctor.v1';
/** Below this the node pool already holds jobs (see drive/nodes/capacity.ts). */
export const DOCTOR_MIN_DISK_GB = 20;
export const DOCTOR_LANES = ['claude', 'codex', 'devin', 'gemini', 'local-model'] as const;
export type DoctorLane = typeof DOCTOR_LANES[number];
type Unknown = typeof UNKNOWN;
export type LaneStatus = 'ready' | 'not-installed' | 'signed-out' | 'unknown';

/** What a probe saw. `signedIn: 'unknown'` means the CLI has no status command Phantom can run
 * or the check itself could not complete; `reason` then says which, overriding the default
 * "no sign-in check" wording. Lane keys are open: the five standard lanes plus any
 * community agent-CLI cap a probe covers. */
export interface NodeProbeReply {
  lanes: Partial<Record<string, { installed: boolean; signedIn: boolean | Unknown; reason?: string }>>;
  repos: string[];
  diskFreeBytes: number | null;
}
/** The node adapter. Resolve null when the computer cannot be probed; it must not throw secrets. */
export type NodeProbe = (node: string, isSelf: boolean) => Promise<NodeProbeReply | null>;

export interface LaneCheck { lane: string; status: LaneStatus; reason?: string }
export interface DoctorNode {
  name: string;
  isSelf: boolean;
  reachable: boolean | Unknown;
  lanes: LaneCheck[];
  repos: string[] | Unknown;
  missingRepos: string[] | Unknown;
  diskFreeGb: number | Unknown;
  /** One plain fix line per known gap. */
  gaps: string[];
  /** Why a fact is unknown. */
  unknowns: string[];
  ready: boolean;
}
export interface NodesDoctor { schema: typeof NODES_DOCTOR_SCHEMA; schemaVersion: 1; asOf: string; nodes: DoctorNode[]; reasons: string[] }
export interface NodesDoctorDeps { view: NodesViewDeps; probe: NodeProbe }

/** unknowns and gaps are reasons and fixes, not a log: several checks can share
 * one cause (an offline computer explains every lane check at once), so an
 * identical line prints once, in first-seen order. */
const note = (list: string[], msg: string): void => { if (!list.includes(msg)) list.push(msg); };

const LOGIN: Partial<Record<string, string>> = { claude: 'claude auth login', codex: 'codex login' };
const BINARY: Record<DoctorLane, string[]> = { claude: ['claude'], codex: ['codex'], devin: ['devin'], gemini: ['gemini'], 'local-model': ['ollama', 'omlx', 'llama-server'] };
const STATUS_ARGS: Partial<Record<DoctorLane, string[]>> = { claude: ['auth', 'status', '--json'], codex: ['login', 'status'] };
const REPO_ROOT = ['Projects', 'ashlrai'];

/** Real probe for this computer: exit codes only, absolute binaries, no shell, no output kept.
 * `executable` is the installed-CLI presence rule — the same executableFile check
 * the join's installedClis/unverifiedCaps pay — injectable so tests never depend
 * on which binaries a host happens to have. */
export function localProbe(run: typeof spawnSync = spawnSync, home: string = homedir(),
  executable: (path: string) => boolean = executableFile): NodeProbeReply {
  // 'ok' the CLI answered 0; 'failed' it ran to a nonzero exit — a real verdict;
  // 'unknown' it could not be spawned, was killed or timed out — never a verdict.
  const probe = (binary: string, args: string[]): 'ok' | 'failed' | 'unknown' => {
    const r = run(binary, args, { timeout: 5000, stdio: 'ignore', shell: false, env: { PATH: process.env['PATH'], HOME: home } });
    return r.error || r.status === null ? 'unknown' : r.status === 0 ? 'ok' : 'failed';
  };
  const lanes: NodeProbeReply['lanes'] = {};
  for (const lane of DOCTOR_LANES) {
    // `installed` is executable-file presence at an allowlisted path — the same
    // rule the join's CLI probes pay, so a directory or non-executable file
    // never reads as an installed CLI. A binary that exists but cannot answer
    // `--version` is installed yet unverifiable — an honest
    // unknown, never "not installed" (that fix would reinstall working software)
    // and never "signed out" (the sign-in check never ran).
    const present = BINARY[lane].flatMap(name => binaryCandidates(name, { home })).filter(executable);
    const binary = present.find(path => probe(path, ['--version']) === 'ok');
    const status = STATUS_ARGS[lane];
    let signedIn: boolean | Unknown = false;
    let reason: string | undefined;
    if (present.length > 0 && binary === undefined) {
      signedIn = UNKNOWN;
      reason = `${lane} is installed but did not answer \`--version\``;
    } else if (binary !== undefined) {
      if (status === undefined) signedIn = lane === 'local-model' ? true : UNKNOWN;
      else {
        const verdict = probe(binary, status);
        if (verdict === 'ok') signedIn = true;
        else if (verdict === 'failed') signedIn = false;
        else {
          signedIn = UNKNOWN;
          reason = `${lane} is installed but did not answer the sign-in check`;
        }
      }
    }
    lanes[lane] = { installed: present.length > 0, signedIn, ...(reason === undefined ? {} : { reason }) };
  }
  // Community agent-CLI caps get the same executable-file check the join pays
  // (unverifiedCliCaps/installedAgentClis): installed means an executable
  // regular file at an allowlisted path, and no community CLI has a sign-in
  // command Phantom can run, so an installed one reports signedIn 'unknown' —
  // never guessed. devin and gemini already have standard-lane rows above and
  // keep their --version verdicts.
  for (const { cap, bins } of COMMUNITY_CLI_CANDIDATES) {
    if (lanes[cap] !== undefined) continue;
    const present = bins.flatMap(name => binaryCandidates(name, { home })).filter(executable);
    lanes[cap] = { installed: present.length > 0, signedIn: present.length > 0 ? UNKNOWN : false };
  }
  const root = join(home, ...REPO_ROOT);
  let repos: string[] = [];
  try { repos = readdirSync(root, { withFileTypes: true }).filter(e => e.isDirectory() && existsSync(join(root, e.name, '.git'))).map(e => e.name).sort(); } catch { /* none */ }
  let diskFreeBytes: number | null = null;
  try { const disk = statfsSync(home); diskFreeBytes = disk.bavail * disk.bsize; } catch { /* unknown */ }
  return { lanes, repos, diskFreeBytes };
}

/** Default adapter: this computer is probed directly. Other computers are not probed yet (stub, see file header). */
export const defaultNodeProbe: NodeProbe = async (_node, isSelf) => (isSelf ? localProbe() : null);

const gb = (bytes: number) => Math.round(bytes / 1e8) / 10;

/** Agent-CLI caps beyond the five standard lanes: the community harnesses a
 * node may advertise through --caps (COMMUNITY_CLI_CANDIDATES in
 * provider-binary.ts). A cap that is also a standard lane (devin, gemini) is
 * not repeated. */
const COMMUNITY_LANE_CAPS: ReadonlySet<string> = new Set(COMMUNITY_CLI_CANDIDATES.map(c => c.cap));

/** The lane checks one node gets: the fleet's five standard lanes plus every
 * community agent-CLI cap it advertises, so a node serving aider or goose is
 * checked for that lane instead of the cap going unexamined. caps UNKNOWN
 * means no advertisement is visible, so only the standard lanes apply. */
function doctorLanesFor(row: NodeRow): string[] {
  const extra = row.lanes === UNKNOWN ? []
    : row.lanes.filter(cap => COMMUNITY_LANE_CAPS.has(cap) && !(DOCTOR_LANES as readonly string[]).includes(cap));
  return [...DOCTOR_LANES, ...extra.sort()];
}

function laneStatus(lane: string, probe: NodeProbeReply | null, caps: string[] | Unknown): LaneCheck {
  const seen = probe?.lanes[lane];
  if (seen) {
    if (!seen.installed) return { lane, status: 'not-installed' };
    if (seen.signedIn === true) return { lane, status: 'ready' };
    if (seen.signedIn === false) return { lane, status: 'signed-out' };
    return { lane, status: 'unknown', reason: seen.reason ?? `${lane} is installed but has no sign-in check Phantom can run` };
  }
  // No probe: a lane the node advertised in its heartbeat is installed and signed in.
  // `local-model` is the report name; the advertisement is the oMLX cap family.
  // caps UNKNOWN means the computer has no node records in this registry at all
  // (never joined, left, or invisible to it), so "not advertised" would assert a
  // negative we cannot see; the advertisement itself is unknown.
  if (caps === UNKNOWN) return { lane, status: 'unknown',
    reason: `${lane} advertisement is unknown (no node records in this registry); installed or signed out is unknown until remote checks exist` };
  if (caps.some(cap => capServesLane(cap, lane))) return { lane, status: 'ready' };
  return { lane, status: 'unknown', reason: `${lane} is not advertised; installed or signed out is unknown until remote checks exist` };
}

export async function readNodesDoctor(deps: NodesDoctorDeps, only?: string): Promise<NodesDoctor> {
  const view = readNodesView(deps.view);
  let registry: ReturnType<typeof readNodesRegistry> | null = null;
  try { registry = deps.view.readRegistry(); } catch { /* disk stays unknown */ }
  const nowMs = Date.parse(view.asOf);
  const safeProbe = async (row: NodeRow) => { try { return await deps.probe(row.name, row.isSelf); } catch { return null; } };
  const rows = view.nodes.filter(n => only === undefined || n.name === only);
  const selfProbe = await safeProbe(view.nodes.find(n => n.isSelf) ?? { name: view.self, isSelf: true } as NodeRow);
  const wanted = selfProbe?.repos ?? null;
  const nodes: DoctorNode[] = [];
  for (const row of rows) {
    const gaps: string[] = [], unknowns: string[] = [];
    const probe = row.reachable === false ? null : row.isSelf ? selfProbe : await safeProbe(row);
    if (row.reachable === false) note(gaps, `${row.name}: not reachable. Wake it and check it is on Tailscale.`);
    else if (row.reachable === UNKNOWN) note(unknowns, `${row.name}: reachability unknown (${view.reasons[0] ?? 'no network read'})`);
    // No live Phantom session means the computer cannot take jobs whatever its
    // lanes advertise; `state` already names the rejoin command when one exists.
    if (row.stateCode === 'not-running') note(gaps, `${row.name}: ${row.state}`);
    const lanes = doctorLanesFor(row).map(lane => laneStatus(lane, probe, row.reachable === false ? UNKNOWN : row.lanes));
    for (const c of lanes) {
      const login = LOGIN[c.lane];
      if (row.reachable === false) c.reason = 'computer is offline';
      if (c.status === 'not-installed') note(gaps, `${row.name}: ${c.lane} is not installed. Install it on that computer${login ? `, then run \`${login}\`` : ''}.`);
      else if (c.status === 'signed-out') note(gaps, `${row.name}: ${c.lane} is not signed in. ${login ? `Run \`${login}\`` : `Sign in to ${c.lane}`} on that computer.`);
      else if (c.status === 'unknown' && c.reason) note(unknowns, `${row.name}: ${c.reason}`);
    }
    // gh is a capability, not a lane CLI: its verdict lives on the node record
    // (`auth`), stamped by the join that advertised gh and refreshed by
    // --probe-auth beats. Routing refuses gh jobs without 'ok', so a
    // gh-advertising computer whose live sessions never reported a working
    // login is a named gap here instead of a cap that silently takes nothing.
    // Only a live session's verdict counts; an offline or stopped computer is
    // already covered by its own gap lines.
    if (row.reachable !== false && row.phantom === 'running' && row.lanes !== UNKNOWN && row.lanes.includes('gh')) {
      if (row.auth === 'missing') {
        note(gaps, `${row.name}: gh is not signed in. Run \`gh auth login\` on that computer; the next \`--probe-auth\` beat (or rejoin) reports ok.`);
      } else if (row.auth === 'unknown') {
        note(unknowns, `${row.name}: gh login unverified — gh jobs cannot route until a \`--probe-auth\` beat reports ok`);
      }
    }
    const diskBytes = probe?.diskFreeBytes ?? registryDiskFree(registry, row, nowMs);
    const diskFreeGb = diskBytes === null ? UNKNOWN : gb(diskBytes);
    if (diskFreeGb === UNKNOWN) note(unknowns, `${row.name}: free disk unknown (no measurement from that computer)`);
    else if (diskFreeGb < DOCTOR_MIN_DISK_GB) note(gaps, `${row.name}: only ${diskFreeGb} GB free; jobs hold under ${DOCTOR_MIN_DISK_GB} GB. Free space on that computer.`);
    const repos = probe ? probe.repos : UNKNOWN;
    const missing = repos !== UNKNOWN && wanted ? wanted.filter(r => !repos.includes(r)) : UNKNOWN;
    if (repos === UNKNOWN) note(unknowns, `${row.name}: repo clones unknown (${row.reachable === false ? 'computer is offline' : 'remote checks do not exist yet'})`);
    else if (missing === UNKNOWN) note(unknowns, `${row.name}: repo list for comparison unavailable from this computer`);
    else if (missing.length) note(gaps, `${row.name}: missing repo ${missing.join(', ')}. Clone ${missing.length === 1 ? 'it' : 'them'} under ~/Projects/ashlrai on that computer.`);
    nodes.push({ name: row.name, isSelf: row.isSelf, reachable: row.reachable, lanes, repos, missingRepos: missing, diskFreeGb, gaps, unknowns,
      ready: gaps.length === 0 && unknowns.length === 0 });
  }
  return { schema: NODES_DOCTOR_SCHEMA, schemaVersion: 1, asOf: view.asOf, nodes, reasons: view.reasons };
}

export function doctorText(report: NodesDoctor): string {
  const words: Record<LaneStatus, string> = { ready: 'ok', 'not-installed': 'not installed', 'signed-out': 'signed out', unknown: 'unknown' };
  // The view-level reasons explain the gaps the per-node lines cannot — for
  // example why a reachable remote computer gets no join command (this
  // computer has no node pool). `phm nodes` and `phm nodes offload` already
  // print them as `note:` lines; the doctor report carries the same list, so
  // its text output shows it too instead of leaving the JSON as the only read.
  const body = report.nodes.length === 0 ? ['No computers known. Run `phm node join` on each computer.']
    : report.nodes.flatMap(n => [
      `${n.name}${n.isSelf ? ' (this computer)' : ''}: ${n.reachable === true ? 'reachable' : n.reachable === false ? 'not reachable' : 'reachability unknown'} | disk ${n.diskFreeGb === UNKNOWN ? 'unknown' : `${n.diskFreeGb} GB free`}`,
      `  ${n.lanes.map(l => `${l.lane} ${words[l.status]}`).join(' | ')}`,
      `  repos: ${n.repos === UNKNOWN ? 'unknown' : n.repos.join(', ') || 'none'}`,
      ...n.gaps.map(g => `  fix: ${g}`), ...n.unknowns.map(u => `  unknown: ${u}`),
      ...(n.ready ? ['  ready for jobs'] : []),
    ]);
  return [...body, ...report.reasons.map(r => `note: ${r}`)].join('\n');
}
