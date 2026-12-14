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
 * A computer with no node records never joined this pool, so every probe fact
 * is unknown for the same reason — non-membership, not a failed check. The
 * doctor says that once: the enrollment command the nodes view already
 * computes (`joinCommand`) as the fix line, or — when this computer has no
 * pool to enroll it into — one unknown line, instead of a per-lane battery of
 * "unknown until remote checks exist" lines that never name the actual step.
 *
 * The checked lane set is per node: the fleet's five standard lanes plus every
 * community agent-CLI cap the node advertises (`--caps aider`, `goose`, ...),
 * so a community node's lanes are examined instead of ignored. A probe that
 * finds a community CLI installed adds its lane even when the node never
 * advertised the cap — installed capacity is honest to show — and that lane
 * gets a caveat naming the re-join `--caps` step, never a gap. The verdict is
 * scoped to what the node advertised: a missing or unverifiable lane is a gap
 * or unknown only when an advertised cap claims it — a computer is never told
 * to install a lane it did not offer — and a lane whose CLI has no
 * Phantom-runnable sign-in check (a community harness, devin, gemini) reads
 * ready on the advertised cap plus confirmed binary presence, the same
 * evidence a remote node's advertisement already gets, with the unverified
 * sign-in kept as a caveat instead of an unknown that blocks `ready` forever.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, statfsSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { binaryCandidates, COMMUNITY_CLI_CANDIDATES, executableFile, providerSessionEnv } from '../drive/nodes/provider-binary.js';
import { capSpellSuggestions } from '../drive/nodes/cap-suggest.js';
import { isLocalModelCap } from '../local-runtime/omlx/models.js';
import { omlxEndpointFix, probeOmlxEndpoint, type OmlxEndpointDeps } from '../drive/nodes/local-model-caps.js';
import { readPoolConfig } from '../drive/nodes/pool-host.js';
import { UNKNOWN } from './runtime-identity.js';
import { capServesLane, poolJoinCommand, readNodesRegistry, readNodesView, registryDiskFree, type NodeRow, type NodesViewDeps } from './nodes-view.js';

export const NODES_DOCTOR_SCHEMA = 'phantom.nodes-doctor.v1';
/** Below this the node pool already holds jobs (see drive/nodes/capacity.ts). */
const DOCTOR_MIN_DISK_GB = 20;
const DOCTOR_LANES = ['claude', 'codex', 'devin', 'gemini', 'local-model'] as const;
type DoctorLane = typeof DOCTOR_LANES[number];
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

interface LaneCheck {
  lane: string;
  status: LaneStatus;
  reason?: string;
  /** True when an advertised cap claims this lane — or when the advertisement
   * itself is unknown, which is treated as claimed rather than asserted absent.
   * Only advertised lanes can produce a gap or a readiness unknown. */
  advertised: boolean;
  /** True when `ready` rests on the advertised cap alone: the CLI is installed
   * but Phantom has no sign-in check for it, so sign-in is unverified. */
  unverifiedSignIn?: boolean;
}
export interface DoctorNode {
  name: string;
  isSelf: boolean;
  reachable: boolean | Unknown;
  lanes: LaneCheck[];
  repos: string[] | Unknown;
  missingRepos: string[] | Unknown;
  diskFreeGb: number | Unknown;
  /** One plain fix line per known gap on an advertised lane, plus the
   * enrollment step for a computer that never joined this pool. */
  gaps: string[];
  /** Why a fact bearing on advertised work is unknown. */
  unknowns: string[];
  /** Non-blocking notes: unverified sign-ins, ready or signed-out lanes the
   * node never advertised. Informational; `ready` does not wait on them. */
  caveats: string[];
  ready: boolean;
}
export interface NodesDoctor {
  schema: typeof NODES_DOCTOR_SCHEMA; readOnly: true; schemaVersion: 1; asOf: string; nodes: DoctorNode[]; reasons: string[];
  /** The command a computer runs to join this registry: the pool enrollment
   * command when this computer belongs to a node pool (`pool: true` — every
   * computer can enroll with it), or this standalone store's own join
   * (`pool: false` — `--owner` is required and the store is single-host, so
   * only this computer joins it). null when the registry could not be read —
   * the join path is then unproven, never guessed. */
  join: { command: string; pool: boolean } | null;
}
export interface NodesDoctorDeps {
  view: NodesViewDeps;
  probe: NodeProbe;
  /** Test seam for this computer's loopback oMLX endpoint check — the same
   *  probe `phm node lanes`, the join reply and `phm node status`/`list`
   *  pay (fetch, timeoutMs, url). Consulted only when this computer's row
   *  advertises a local-model cap: 'down' (nothing listening) means the
   *  advertised caps cannot serve jobs until `omlx serve` runs, so the row
   *  gets a fix line. Peers are never probed — their endpoint is loopback
   *  on their own machine — and 'up'/'unknown'/an unrun probe mark
   *  nothing: unknown stays unknown, never a guessed verdict. */
  omlxEndpoint?: OmlxEndpointDeps;
  /** This computer's node-pool role — the same answer `readPoolConfig`
   *  gives the fleet verbs' delegation check — consulted only when the
   *  registry read failed, to tell a broken store the verbs themselves
   *  need (the standalone nodes/nodes.json, the backup witness store, an
   *  invalid pool config) from a pool primary's display mirror, whose
   *  corruption degrades `phm nodes` but leaves join/beat/pull working
   *  over the SSH witness. Injectable so tests never touch a real home;
   *  the default reads the live config, and a config that cannot be read
   *  counts as blocking — the verbs refuse on it too. */
  poolRole?: () => 'primary' | 'backup' | 'worker' | null;
}

/** unknowns and gaps are reasons and fixes, not a log: several checks can share
 * one cause (an offline computer explains every lane check at once), so an
 * identical line prints once, in first-seen order. */
const note = (list: string[], msg: string): void => { if (!list.includes(msg)) list.push(msg); };

const LOGIN: Partial<Record<string, string>> = { claude: 'claude auth login', codex: 'codex login' };
/** What "install it" names when the lane name does not say what to install:
 * local-model is the report name for the oMLX cap family, whose only install
 * is the commissioning doc's dedicated venv — a bare "Install it" would not
 * say what the lane needs or where the steps live. */
const INSTALL: Partial<Record<string, string>> = { 'local-model': 'oMLX (docs/OMLX-SMALL-MACS.md)' };
/** The binary whose presence proves a lane's CLI installed. `local-model` is
 * the doctor/`--can-take` report name for the oMLX cap family
 * (capServesLane → isLocalModelCap): only `omlx` — the CLI `omlx serve` runs
 * from — backs those caps, so an ollama or llama-server install must not
 * read as this lane installed. */
const BINARY: Record<DoctorLane, string[]> = { claude: ['claude'], codex: ['codex'], devin: ['devin'], gemini: ['gemini'], 'local-model': ['omlx'] };
const STATUS_ARGS: Partial<Record<DoctorLane, string[]>> = { claude: ['auth', 'status', '--json'], codex: ['login', 'status'] };
/** Lanes with a Phantom-runnable sign-in check. Everything else — devin,
 * gemini, the community agent-CLI caps — can only ever report sign-in
 * 'unknown', so an unknown there means "no check exists", never "check
 * failed". */
const SIGN_IN_CHECK_LANES: ReadonlySet<string> = new Set(Object.keys(STATUS_ARGS));
const REPO_ROOT = ['Projects', 'ashlrai'];

/** Real probe for this computer: exit codes only, absolute binaries, no shell, no output kept.
 * `executable` is the installed-CLI presence rule — the same executableFile check
 * the join's installedClis/unverifiedCaps pay — injectable so tests never depend
 * on which binaries a host happens to have. */
export function localProbe(run: typeof spawnSync = spawnSync, home: string = homedir(),
  executable: (path: string) => boolean = executableFile): NodeProbeReply {
  // 'ok' the CLI answered 0; 'failed' it ran to a nonzero exit — a real verdict;
  // 'unknown' it could not be spawned, was killed or timed out — never a verdict.
  // The --version and sign-in checks run under the same scrubbed session env
  // the join's provider probes pay (providerSessionEnv): a bare {PATH, HOME}
  // stripped USER/LOGNAME and the CLI-home vars a login lives under
  // (CLAUDE_CONFIG_DIR, CODEX_HOME, the XDG dirs), so this probe could read a
  // signed-in machine as signed-out while `phm node contributor status`, the
  // join reply and `phm node status`/`list` — all on probeProviderStates —
  // reported ok: two surfaces disagreeing on the same machine's sign-in. HOME
  // pins to the probed home so a test's scratch home stays isolated; every
  // other var is the allowlisted session set, secrets dropped.
  const sessionEnv = { ...providerSessionEnv(), HOME: home };
  const probe = (binary: string, args: string[]): 'ok' | 'failed' | 'unknown' => {
    const r = run(binary, args, { timeout: 5000, stdio: 'ignore', shell: false, env: sessionEnv });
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
    // Install dirs binaryCandidates' shared allowlist does not carry: the
    // oMLX commissioning doc installs `omlx` into a dedicated user venv at
    // ~/.local/share/ashlr/omlx-venv (docs/OMLX-SMALL-MACS.md), outside every
    // generic CLI dir — without it a correctly commissioned node reads
    // "not installed".
    const extraDirs = lane === 'local-model' && isAbsolute(home)
      ? [join(home, '.local', 'share', 'ashlr', 'omlx-venv', 'bin')] : [];
    const present = BINARY[lane].flatMap(name => [
      ...binaryCandidates(name, { home }),
      ...extraDirs.map(dir => join(dir, name)),
    ]).filter(executable);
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
 * means no advertisement is visible, so only the standard lanes apply. A probe
 * that reports a community CLI installed adds its lane too: the binary is
 * real capacity this computer could serve, and the per-lane verdict below
 * keeps it a caveat — never a gap — until an advertisement claims it. Remote
 * probes do not exist yet, so today only this computer's own check adds
 * lanes. */
function doctorLanesFor(row: NodeRow, probe: NodeProbeReply | null): string[] {
  const standard = new Set<string>(DOCTOR_LANES);
  const extra = new Set(row.lanes === UNKNOWN ? []
    : row.lanes.filter(cap => COMMUNITY_LANE_CAPS.has(cap) && !standard.has(cap)));
  if (probe !== null) {
    for (const cap of COMMUNITY_LANE_CAPS) {
      if (!standard.has(cap) && probe.lanes[cap]?.installed === true) extra.add(cap);
    }
  }
  return [...DOCTOR_LANES, ...[...extra].sort()];
}

function laneStatus(lane: string, probe: NodeProbeReply | null, caps: string[] | Unknown): LaneCheck {
  // The advertised caps are the claim jobs route on, so they decide whether a
  // lane check can gate readiness. caps UNKNOWN means the computer has no
  // node records in this registry at all (never joined, left, or invisible to
  // it), so "not advertised" would assert a negative we cannot see — every
  // lane then counts as claimed, the same conservative reading the unknown
  // advertisement reason already gives.
  const advertised = caps === UNKNOWN || caps.some(cap => capServesLane(cap, lane));
  const seen = probe?.lanes[lane];
  if (seen) {
    if (!seen.installed) return { lane, status: 'not-installed', advertised };
    if (seen.signedIn === true) return { lane, status: 'ready', advertised };
    if (seen.signedIn === false) return { lane, status: 'signed-out', advertised };
    if (!SIGN_IN_CHECK_LANES.has(lane) && seen.reason === undefined) {
      // No Phantom-runnable sign-in check exists for this CLI: an advertised,
      // installed lane is then as ready as the evidence allows — the same
      // verdict a remote node's advertisement already gets — flagged so the
      // unverified sign-in still prints as a caveat. Unadvertised, the lane
      // stays an honest unknown that gates nothing.
      if (advertised) return { lane, status: 'ready', advertised, unverifiedSignIn: true };
      return { lane, status: 'unknown', advertised, reason: `${lane} is installed but has no sign-in check Phantom can run` };
    }
    return { lane, status: 'unknown', advertised, reason: seen.reason ?? `${lane} is installed but has no sign-in check Phantom can run` };
  }
  // No probe: a lane the node advertised in its heartbeat is installed and signed in.
  // `local-model` is the report name; the advertisement is the oMLX cap family.
  if (caps === UNKNOWN) return { lane, status: 'unknown', advertised,
    reason: `${lane} advertisement is unknown (no node records in this registry); installed or signed out is unknown until remote checks exist` };
  if (caps.some(cap => capServesLane(cap, lane))) return { lane, status: 'ready', advertised };
  return { lane, status: 'unknown', advertised, reason: `${lane} is not advertised; installed or signed out is unknown until remote checks exist` };
}

export async function readNodesDoctor(deps: NodesDoctorDeps, only?: string): Promise<NodesDoctor> {
  const view = readNodesView(deps.view);
  let registry: ReturnType<typeof readNodesRegistry> | null = null;
  try { registry = deps.view.readRegistry(); } catch { /* disk stays unknown */ }
  // A failed registry read is this computer's own defect only when the file
  // that failed is one `phm node` verbs actually read. readNodesRegistry
  // throws 'Node list unreadable' for the standalone nodes/nodes.json, the
  // backup witness store, an invalid pool config and a pool primary's
  // primary-mirror.json alike — but the mirror is display evidence ("no
  // path loads this as authority", pool-host.ts), so on a primary its
  // corruption degrades `phm nodes` while join/beat/pull still reach the
  // witness over SSH, and this computer stays ready. Every other role —
  // or a config that cannot be read at all, which the verbs refuse on —
  // means the broken store is one the verbs need, so self cannot take
  // jobs and the row gets a gap instead of a silent "ready for jobs".
  const storeBlocksVerbs = registry === null && (() => {
    try { return (deps.poolRole ?? (() => readPoolConfig()?.role ?? null))() !== 'primary'; }
    catch { return true; }
  })();
  const nowMs = Date.parse(view.asOf);
  const safeProbe = async (row: NodeRow) => { try { return await deps.probe(row.name, row.isSelf); } catch { return null; } };
  const rows = view.nodes.filter(n => only === undefined || n.name === only);
  const selfProbe = await safeProbe(view.nodes.find(n => n.isSelf) ?? { name: view.self, isSelf: true } as NodeRow);
  const wanted = selfProbe?.repos ?? null;
  // This computer's advertised local-model caps get the same loopback
  // endpoint re-check the join reply, `phm node lanes` and `phm node
  // status`/`list` pay: install and sign-in verdicts can all pass while
  // `omlx serve` is stopped (or was never started), leaving caps that
  // claim compute nothing can serve — the dishonest-capacity class every
  // other doctor gap names. The probe is paid once, only when a self row
  // in this report actually advertises a local-model cap and is reachable
  // enough to evaluate; peers are never probed because their endpoint is
  // loopback on their own machine — the same boundary the binary and
  // sign-in probes already draw. A probe that cannot run marks nothing.
  const selfAdvertisesLocal = rows.some(row => row.isSelf && row.reachable !== false
    && row.lanes !== UNKNOWN && row.lanes.some(isLocalModelCap));
  const omlxEndpoint = selfAdvertisesLocal
    ? await (async () => { try { return await probeOmlxEndpoint(deps.omlxEndpoint); } catch { return undefined; } })()
    : undefined;
  const nodes: DoctorNode[] = [];
  for (const row of rows) {
    const gaps: string[] = [], unknowns: string[] = [], caveats: string[] = [];
    const probe = row.reachable === false ? null : row.isSelf ? selfProbe : await safeProbe(row);
    if (row.reachable === false) note(gaps, `${row.name}: not reachable. Wake it and check it is on Tailscale.`);
    else if (row.reachable === UNKNOWN) note(unknowns, `${row.name}: reachability unknown (${view.reasons[0] ?? 'no network read'})`);
    // A computer with no node records never joined this pool: every lane, disk
    // and repo check below can only answer unknown, all for the same reason.
    // Report membership once — the enrollment command the view computed, or
    // the missing pool — instead of a per-check battery that never names the
    // step that would change the answer. An offline computer is the exception:
    // reachability, not membership, is what explains its unknowns, so they
    // keep the shared 'computer is offline' wording (the join line still
    // prints when a pool offers one — enrollment is true either way). The
    // per-check unknowns are suppressed only when no probe answered at all
    // (`opaque`): a probe that did answer still reports what it saw, and the
    // membership line stands either way — a non-member cannot take jobs.
    const unjoined = !row.joined;
    const memberless = unjoined && row.reachable !== false;
    const opaque = memberless && probe === null;
    if (unjoined && row.joinCommand !== null) {
      note(gaps, `${row.name}: not joined to this pool. On that computer run \`${row.joinCommand}\`.`);
    } else if (memberless) {
      note(unknowns, `${row.name}: not joined; this computer has no node pool to join it`);
    }
    // No live Phantom session means the computer cannot take jobs whatever its
    // lanes advertise; `state` already names the rejoin command when one exists.
    // For an unjoined computer that state line is the same enrollment command
    // the membership line above prints, so the generic form would only repeat it.
    if (row.stateCode === 'not-running' && row.joined) note(gaps, `${row.name}: ${row.state}`);
    // A live session whose heartbeat aged past the router's freshness window
    // keeps its claims but is offered no new work — the same heartbeatStale
    // verdict `phm node status` prints as `live (heartbeat stale)`. "ready
    // for jobs" would certify the one thing it cannot do, so it is a gap:
    // the remedy is restoring the beat on that computer (its beat watch, or
    // the pool worker that holds it), which `phm node status` there names.
    // An offline computer is already covered by its reachability gap.
    if (row.heartbeatStale === true && row.reachable !== false) {
      note(gaps, `${row.name}: Phantom is running but its heartbeat is stale — the router offers it no new work until it beats again; on that computer keep its node beat (or pool worker) alive — \`phm node status\` there names the session.`);
    }
    // This computer's own registry read failed on a store the verbs need:
    // join, beat, pull and the claim verbs all refuse on it, so lane, disk
    // and repo readiness cannot make the row "ready for jobs" — the same
    // broken-store verdict `phm node contributor status` reports as
    // localNodesStore, here as the gap that keeps `ready` honest. Peers are
    // untouched: their stores live on their own machines.
    if (row.isSelf && storeBlocksVerbs) {
      note(gaps, `${row.name}: this computer's node registry could not be read — the store file failed its integrity checks, so the \`phm node\` verbs that read it refuse until it is repaired; inspect the file the \`phm node\` error names and, if it cannot be repaired, move it aside and rejoin — the store never resets its records on its own.`);
    }
    const lanes = doctorLanesFor(row, probe).map(lane => laneStatus(lane, probe, row.reachable === false ? UNKNOWN : row.lanes));
    // This computer with no node records has the same unseen advertisement a
    // memberless peer does — a first join, or a rejoin after leave removed
    // the record, is the step that changes the answer and the state line
    // above already names it. `advertised` stays the conservative readiness
    // reading, but it must not mint fix lines: the local probe always
    // answers here, so without this guard a never-joined machine would get
    // an install demand for every lane CLI it lacks — lanes it never
    // claimed. The lane rows still carry their honest statuses.
    const capsUnseen = row.isSelf && row.lanes === UNKNOWN;
    for (const c of lanes) {
      const login = LOGIN[c.lane];
      if (row.reachable === false) c.reason = 'computer is offline';
      if (capsUnseen) continue;
      // A lane the node never advertised is information, not a defect: its
      // status still shows in the lane list, but only an advertised lane can
      // produce a fix line or a readiness unknown.
      if (c.status === 'not-installed') {
        if (c.advertised) note(gaps, `${row.name}: ${c.lane} is not installed. Install ${INSTALL[c.lane] ?? 'it'} on that computer${login ? `, then run \`${login}\`` : ''}.`);
      } else if (c.status === 'signed-out') {
        if (c.advertised) note(gaps, `${row.name}: ${c.lane} is not signed in. ${login ? `Run \`${login}\`` : `Sign in to ${c.lane}`} on that computer.`);
        else note(caveats, `${row.name}: ${c.lane} is installed but signed out and not advertised — sign in, then advertise it at join to serve ${c.lane} jobs`);
      } else if (c.status === 'unknown') {
        // opaque: the no-records advertisement reason is the membership
        // line above, not a per-lane finding — the lane row still carries it.
        if (c.advertised && c.reason && !opaque) note(unknowns, `${row.name}: ${c.reason}`);
        // A probe-found community CLI the node never advertised is installed
        // capacity sitting idle: name the re-join --caps step that claims it,
        // the same hint a signed-out unadvertised lane already gets.
        else if (!c.advertised && COMMUNITY_LANE_CAPS.has(c.lane) && probe?.lanes[c.lane]?.installed === true)
          note(caveats, `${row.name}: ${c.lane} is installed but not advertised — re-join naming it in --caps to serve ${c.lane} jobs`);
      } else if (c.unverifiedSignIn === true) {
        note(caveats, `${row.name}: ${c.lane} is installed and advertised, but Phantom has no sign-in check for it — sign-in is unverified`);
      } else if (!c.advertised) {
        // Ready but unadvertised is proven capacity sitting idle — the same
        // class the installed-but-unknown community lane above names a fix
        // for, so this verdict names the step that claims it too. Provider
        // and community lanes advertise through `--caps` under their own
        // name; the local-model lane is different — `capServesLane` serves it
        // only from the oMLX cap family the lane plan derives at join, so
        // `--caps local-model` would advertise a name that serves nothing.
        // Its fix is the plan (`phm node lanes`) plus the re-join that picks
        // the advertised caps up, never a --caps spelling.
        const fix = c.lane === 'local-model'
          ? 'the oMLX lane plan backs its advertised caps — check `phm node lanes`, then re-join to serve local-model jobs'
          : `re-join naming it in --caps to serve ${c.lane} jobs`;
        note(caveats, `${row.name}: ${c.lane} is ready but not advertised — ${fix}`);
      }
    }
    // An advertised cap that near-misses a known lane spelling claims a lane
    // no job requires — the join's capSuggestions warning is a one-shot reply
    // and nothing re-flags it, so without this caveat the computer reads
    // ready while the intended lane silently takes nothing. The check is the
    // same pure vocabulary match (no machine probe), exact for peer rows
    // too: the advertised names are all it reads. It stays a caveat, never a
    // gap — capability names are open, so the advertisement may be deliberate
    // and `ready` does not wait on a spelling guess.
    if (row.lanes !== UNKNOWN) {
      const pairs = Object.entries(capSpellSuggestions(row.lanes))
        .map(([typed, fix]) => `'${typed}' looks like '${fix}'`).join(', ');
      if (pairs !== '') {
        note(caveats, `${row.name}: advertised caps that look like misspellings of known lanes — ${pairs}; a job requiring the corrected name will not route to it. Re-join --caps naming it on that computer if one was meant (capability names are open — the join stands as typed).`);
      }
    }
    // The oMLX endpoint is machine state the lane checks cannot see: a
    // 'local-model ok' row still cannot serve its advertised caps while
    // nothing listens on the loopback endpoint, so the proven-down read
    // earns its own fix line — `omlx serve` is the whole remedy, the same
    // one `phm node lanes` and the join reply name, unless the lane probe
    // already proved the `omlx` CLI itself absent: then the serve step
    // cannot run at all and the fix is the commissioning install first —
    // the same omlxEndpointFix wording every other surface prints. Only
    // this computer is ever probed (omlxEndpoint above), and only the
    // proven 'down' verdict marks: 'up' serves, 'unknown' is a check that
    // could not complete.
    if (row.isSelf && omlxEndpoint === 'down') {
      const localModel = lanes.find(c => c.lane === 'local-model');
      note(gaps, `${row.name}: local-model is advertised but no oMLX server answered — the advertised caps cannot serve jobs ${omlxEndpointFix(localModel?.status === 'not-installed' ? 'missing' : undefined)} (docs/OMLX-SMALL-MACS.md).`);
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
    if (diskFreeGb === UNKNOWN) { if (!opaque) note(unknowns, `${row.name}: free disk unknown (no measurement from that computer)`); }
    else if (diskFreeGb < DOCTOR_MIN_DISK_GB) note(gaps, `${row.name}: only ${diskFreeGb} GB free; jobs hold under ${DOCTOR_MIN_DISK_GB} GB. Free space on that computer.`);
    const repos = probe ? probe.repos : UNKNOWN;
    const missing = repos !== UNKNOWN && wanted ? wanted.filter(r => !repos.includes(r)) : UNKNOWN;
    if (repos === UNKNOWN) { if (!opaque) note(unknowns, `${row.name}: repo clones unknown (${row.reachable === false ? 'computer is offline' : 'remote checks do not exist yet'})`); }
    else if (missing === UNKNOWN) note(unknowns, `${row.name}: repo list for comparison unavailable from this computer`);
    else if (missing.length) note(gaps, `${row.name}: missing repo ${missing.join(', ')}. Clone ${missing.length === 1 ? 'it' : 'them'} under ~/Projects/ashlrai on that computer.`);
    nodes.push({ name: row.name, isSelf: row.isSelf, reachable: row.reachable, lanes, repos, missingRepos: missing, diskFreeGb, gaps, unknowns, caveats,
      ready: gaps.length === 0 && unknowns.length === 0 });
  }
  // The join path a new computer takes, from the same registry read the disk
  // fallback uses: a pool member enrolls with the owner/primary/backup
  // command (bare `phm node join` resolves it from pool config); a standalone
  // store has no pool, so its join is this computer's own `--owner` join —
  // `--watch` because a bare join's session dies 30 s after its last beat.
  const join = registry === null ? null
    : registry.pool !== null ? { command: poolJoinCommand(registry.pool)!, pool: true }
    : { command: 'phm node join --owner <scope> --watch', pool: false };
  return { schema: NODES_DOCTOR_SCHEMA, readOnly: true, schemaVersion: 1, asOf: view.asOf, nodes, reasons: view.reasons, join };
}

export function doctorText(report: NodesDoctor): string {
  const words: Record<LaneStatus, string> = { ready: 'ok', 'not-installed': 'not installed', 'signed-out': 'signed out', unknown: 'unknown' };
  // The view-level reasons explain the gaps the per-node lines cannot — for
  // example why a reachable remote computer gets no join command (this
  // computer has no node pool). `phm nodes` and `phm nodes offload` already
  // print them as `note:` lines; the doctor report carries the same list, so
  // its text output shows it too instead of leaving the JSON as the only read.
  // An empty fleet still owes the reader the way in: the pool enrollment
  // command every computer can run, or — for a standalone store, whose join
  // requires --owner and is single-host — this computer's own join. A null
  // join means the registry could not be read, so no command is claimed.
  const empty = report.join === null ? 'No computers known.'
    : report.join.pool ? `No computers known. On each computer run: \`${report.join.command}\`.`
    : `No computers known. On this computer run: \`${report.join.command}\` — a standalone registry is single-host, so other computers cannot join it.`;
  const body = report.nodes.length === 0 ? [empty]
    : report.nodes.flatMap(n => [
      `${n.name}${n.isSelf ? ' (this computer)' : ''}: ${n.reachable === true ? 'reachable' : n.reachable === false ? 'not reachable' : 'reachability unknown'} | disk ${n.diskFreeGb === UNKNOWN ? 'unknown' : `${n.diskFreeGb} GB free`}`,
      `  ${n.lanes.map(l => `${l.lane} ${words[l.status]}`).join(' | ')}`,
      `  repos: ${n.repos === UNKNOWN ? 'unknown' : n.repos.join(', ') || 'none'}`,
      ...n.gaps.map(g => `  fix: ${g}`), ...n.unknowns.map(u => `  unknown: ${u}`), ...n.caveats.map(c => `  caveat: ${c}`),
      ...(n.ready ? ['  ready for jobs'] : []),
    ]);
  return [...body, ...report.reasons.map(r => `note: ${r}`)].join('\n');
}
