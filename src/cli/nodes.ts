/** `phm nodes [--json] [--can-take <lane>]`: one read-only row per known computer. Thin: core/fleet/nodes-view.ts does the work. */
import { validCap } from '../core/drive/nodes/state.js';
import { unverifiedCliCaps, type ProviderBinaryDeps } from '../core/drive/nodes/provider-binary.js';
import { readQueueOrder } from '../core/queue/order.js';
import { planNode, readNodesPlan, type NodesPlan } from '../core/fleet/nodes-plan.js';
import { defaultNodeProbe, doctorText, readNodesDoctor, type NodeProbe } from '../core/fleet/nodes-doctor.js';
import { offloadText, readNodesOffload, writeOffloadEnabled, readOffloadEnabled, type NodesOffloadDeps } from '../core/fleet/nodes-offload.js';
import { defaultRunsDir, dispatchNodeJob, planOnlyAdapter, type NodeDispatchDeps, type NodeDispatchResult } from '../core/fleet/nodes-dispatch.js';
import { UNKNOWN } from '../core/fleet/runtime-identity.js';
import { poolText, readNodesPool } from '../core/fleet/nodes-pool.js';
import { readHostLoad } from '../core/fleet/host-load.js';
import { parseAdmissionCtl } from '../core/fleet/load-owners.js';
import { readEngineAdmission } from '../core/fleet/engine-admission-view.js';
import { readStableRegularFile } from '../core/util/stable-file-read.js';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { chooseNodeForLane, defaultNodesViewDeps, nodesThatCanTake, readNodesView, selfUnverifiedCaps, type NodeRow, type NodesViewDeps } from '../core/fleet/nodes-view.js';

/** `phm nodes` deps: the view's sources plus the file-presence probe the
 * self-row unverified-caps check pays — the same allowlisted-path rule the
 * join reply and `phm node status`/`list` apply (home, platform, execPath,
 * executable). Tests substitute `executable` so no host binary is consulted. */
export interface NodesCliDeps extends NodesViewDeps {
  cliBinaryDeps?: ProviderBinaryDeps;
}

const USAGE = `Usage: phm nodes [--json] [--discover] [--can-take <lane>]
       phm nodes pool [--json]
       phm nodes plan [--json]
       phm nodes doctor [--node <name>] [--json]
       phm nodes offload [--dry-run] [--json]
       phm nodes offload on|off
       phm nodes dispatch <job-id> --node <name> [--dry-run] [--json]

One row per known computer: reachable or not, whether Phantom is running there,
free memory, CPU headroom, lanes, free slots, running jobs, open work its live
sessions could claim and a plain-words state.
This computer's row also names advertised agent-CLI caps whose binary is not at
Phantom's checked install paths (unverified caps ...) — the same live check
phm node status/list re-run; a peer's caps are checked on that computer by
phm nodes doctor, never against this filesystem. A computer whose advertised
phm-<version> build differs from this machine's running build earns a
"phm <version> <behind|ahead>" tag — the drift verdict node status annotates
and self-update plans a rejoin for; --json carries phmVersion/drift per row.
--can-take <lane> lists only the computers that can take a job for that lane now.
--discover also lists Tailscale computers that have not joined, each with the command that joins it to this
computer's node pool (run it on that computer; no command when this computer has no node pool). JSON adds
"discovered" with the same rows.
It recommends a ready remote computer, then this computer if no remote is ready.
pool: your Macs as one pool (this Mac first): online, offline or unknown, free slots,
running jobs, load, free memory and disk, whether offload is on, when it was last seen,
and one total line such as "2 Macs, 11 free slots". Offload is known only for this Mac.
plan: how many more jobs each computer could take now, and which queued job fits
which computer. Queued jobs no computer can take are grouped by lane with the
reason ("waiting: 2 gemini jobs (no computer advertises the gemini lane)").
It only plans; it launches, moves and stops nothing.
doctor: what each joined computer is missing before it can take the jobs it
advertises: reachable, which lane CLIs (claude, codex, devin, gemini, local
model, plus any community agent CLI the computer advertises such as aider or
goose — and, on this computer, any community CLI the probe finds installed
even unadvertised) are installed and signed in, the gh login a computer
advertising the gh cap last reported ("ok" routes gh jobs; anything else is a
fix or an unknown line), which ashlrai repo clones exist and free disk. Fix
lines and the "ready for jobs" verdict cover advertised lanes only — a lane
the computer never advertised is listed but never counted as a gap; caveat
lines name unverified sign-ins, ready lanes left unadvertised, and installed
community CLIs a re-join --caps could claim. A computer that never joined
this pool gets the enrollment command as its one fix line (or one unknown
line when this computer has no pool) instead of per-check unknowns.
Other computers show unknown where they cannot be checked yet.
offload: opt-in, off by default. When this computer would hold a launch (over load
or memory held) and another computer is ready for the lane — a live heartbeat,
the advertised cap and no known doctor gap — a ready job the node router could
claim is chosen for that computer and one event records why. Running jobs never
move, a computer never gets more jobs than its free slots, and with no ready
computer the job keeps waiting here. --dry-run only shows what would move.
on|off flips the setting.
dispatch: hand one queued job to another computer. <job-id> must be a job the
plan assigns to --node <name>; the kill switch <runs dir>/queue/nodes-dispatch.off
(or ORCH_OFF) refuses first, an unknown computer, an unassignable job and this
computer's own jobs are refused with the reason, and a computer that is not
reachable, lacks the lane CLI or is signed out never starts. No remote runner
is connected yet, so a dispatch that passes the plan checks answers dry-run
with the steps it would run and starts nothing; --dry-run asks for that plan
even when a runner is connected. Exit 0 for dry-run or started, 1 for refused,
2 for bad usage.
None of these verbs change a network, security or pool setting.`;

const unknownOr = <T>(value: T | 'unknown', show: (known: T) => string): string => (value === 'unknown' ? 'unknown' : show(value));

function line(node: NodeRow, unverified?: ReadonlyMap<string, readonly string[]>): string {
  const missing = unverified?.get(node.name);
  return [
    `${node.name}${node.isSelf ? ' (this computer)' : ''}: ${node.state}`,
    `memory free ${unknownOr(node.freeMemoryBytes, bytes => `${(bytes / 1024 ** 3).toFixed(1)} GB`)}`,
    `disk free ${unknownOr(node.diskFreeBytes, bytes => `${(bytes / 1024 ** 3).toFixed(1)} GB`)}`,
    `CPU free ${unknownOr(node.cpuHeadroomPercent, percent => `${percent}%`)}`,
    `lanes ${unknownOr(node.lanes, lanes => lanes.join(',') || 'none')}`,
    // This computer's advertised agent-CLI caps re-checked against the
    // binaries actually present — the join's unverifiedCaps warning is a
    // one-shot reply, so without this tag a cap installed nowhere would read
    // as ready on the fleet overview forever. A miss means "not at an
    // allowlisted path", never proof the lane is unservable.
    ...(missing !== undefined && missing.length > 0 ? [`unverified caps ${missing.join(',')}`] : []),
    // Only a gh-advertising computer has a verdict to report; everyone else's
    // row stays as quiet as before.
    ...(Array.isArray(node.lanes) && node.lanes.includes('gh') ? [`gh auth ${node.auth}`] : []),
    // The advertised build drifted from this machine's running phm — the same
    // verdict `phm node status` annotates and `phm node self-update` plans a
    // rejoin for. drift is set only for a confirmed different build, so the
    // tag names the advertised version beside the verdict; a current,
    // unreported or unmeasurable build adds nothing, keeping same-build rows
    // quiet. A fleet operator reads this as "which computers need a rejoin".
    ...(node.drift !== undefined && node.phmVersion !== undefined ? [`phm ${node.phmVersion} ${node.drift}`] : []),
    // The plan's slot rule, not the raw advertisement: an offline, not-running
    // or held computer reads 0 and an unconfirmed one reads unknown, the same
    // number `phm nodes plan` suggests and `phm nodes pool` totals.
    `free slots ${unknownOr(planNode(node).suggested_slots, String)}`,
    `jobs ${unknownOr(node.jobsRunning, jobs => String(jobs.length))}`,
    // Open work this computer's live sessions could claim — shown only as a
    // real count: "open unknown" on every peer row the registry cannot see
    // would be noise, and a machine with no live session has nothing to
    // report, not a verified zero.
    ...(typeof node.openJobs === 'number' ? [`open ${node.openJobs}`] : []),
  ].join(' | ');
}

const slotWords = (slots: number | 'unknown'): string => (slots === 'unknown' ? 'slots unknown' : `${slots} ${slots === 1 ? 'slot' : 'slots'}`);

function planText(plan: NodesPlan): string {
  const rows = plan.nodes.map(n => `${n.online === true ? '●' : n.online === false ? '○' : '?'} ${n.name}: ${slotWords(n.suggested_slots)} | ${n.why}`);
  const jobs = plan.assignable.length ? plan.assignable.map(a => `${a.job} -> ${a.node}`) : [plan.unassigned === 'unknown' ? 'Queued jobs unknown.' : 'No queued job fits a computer now.'];
  const waiting = plan.unassigned_reasons.map(u => `waiting: ${u.jobs} ${u.lane} ${u.jobs === 1 ? 'job' : 'jobs'} (${u.why})`);
  return [...rows, '', ...jobs, ...waiting, ...plan.reasons.map(reason => `note: ${reason}`)].join('\n');
}

/** `phm nodes plan [--json]`: read only; plans and never launches, moves or stops anything. */
async function cmdNodesPlan(args: string[], deps: NodesViewDeps, readQueue: typeof readQueueOrder): Promise<number> {
  if (args.length > 1 || (args.length === 1 && args[0] !== '--json')) { console.error(USAGE); return 2; }
  const plan = await readNodesPlan({ view: deps, readQueue: () => readQueue() });
  console.log(args.length ? JSON.stringify(plan, null, 2) : planText(plan));
  return 0;
}

/** `phm nodes doctor [--node <name>] [--json]`: read only readiness check per joined computer. */
async function cmdNodesDoctor(args: string[], deps: NodesViewDeps, probe: NodeProbe): Promise<number> {
  let json = false, node: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--help' || arg === '-h') { console.log(USAGE); return 0; }
    if (arg === '--json' && !json) json = true;
    else if (arg === '--node' && node === undefined && args[i + 1] && !args[i + 1]!.startsWith('-')) node = args[++i]!;
    // --node=<name> spells the same flag as --node <name> — the form the node,
    // org and pool parsers already take — so a scripted doctor read accepts it.
    else if (arg.startsWith('--node=') && node === undefined && arg.length > '--node='.length) node = arg.slice('--node='.length);
    else { console.error(USAGE); return 2; }
  }
  const report = await readNodesDoctor({ view: deps, probe }, node);
  if (node !== undefined && !report.nodes.length) { console.error(`No computer named ${node}. Run \`phm nodes\` to list them.`); return 1; }
  console.log(json ? JSON.stringify(report, null, 2) : doctorText(report));
  return 0;
}

/** `phm nodes pool [--json]`: read only; the joined Macs as one pool. */
function cmdNodesPool(args: string[], deps: NodesViewDeps): number {
  if (args.includes('--help') || args.includes('-h')) { console.log(USAGE); return 0; }
  if (args.length > 1 || (args.length === 1 && args[0] !== '--json')) { console.error(USAGE); return 2; }
  const pool = readNodesPool({ view: deps });
  console.log(args.length ? JSON.stringify(pool, null, 2) : poolText(pool));
  return 0;
}

function dispatchText(result: NodeDispatchResult): string {
  const lane = result.lane === UNKNOWN ? '' : ` (${result.lane} lane)`;
  const lines = [`${result.job} -> ${result.node}${lane}: ${result.outcome}.`, result.why];
  if (result.outcome !== 'refused' && result.steps.length > 0) {
    lines.push('', result.outcome === 'started' ? 'Ran:' : 'Would run:', ...result.steps.map(step => `  ${step}`));
  }
  return lines.join('\n');
}

/** `phm nodes dispatch <job-id> --node <name> [--dry-run] [--json]`: the plan checks and probe gates live in core/fleet/nodes-dispatch.ts; this only parses argv and prints the verdict. */
async function cmdNodesDispatch(args: string[], deps: NodesViewDeps, readQueue: typeof readQueueOrder, dispatch: Partial<NodeDispatchDeps>): Promise<number> {
  if (args.includes('--help') || args.includes('-h')) { console.log(USAGE); return 0; }
  let json = false, dryRun = false, node: string | undefined;
  const positional: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--json' && !json) json = true;
    else if (arg === '--dry-run' && !dryRun) dryRun = true;
    else if (arg === '--node' && node === undefined && args[i + 1] && !args[i + 1]!.startsWith('-')) node = args[++i]!;
    // --node=<name> spells the same flag as --node <name>, matching the form
    // the doctor parser already takes.
    else if (arg.startsWith('--node=') && node === undefined && arg.length > '--node='.length) node = arg.slice('--node='.length);
    else if (!arg.startsWith('-')) positional.push(arg);
    else { console.error(USAGE); return 2; }
  }
  const job = positional.length === 1 ? positional[0]! : undefined;
  if (job === undefined || node === undefined) { console.error(USAGE); return 2; }
  const result = await dispatchNodeJob({
    readPlan: dispatch.readPlan ?? (() => readNodesPlan({ view: deps, readQueue: () => readQueue() })),
    adapter: dispatch.adapter ?? planOnlyAdapter,
    runsDir: dispatch.runsDir ?? defaultRunsDir(),
    self: dispatch.self ?? readNodesView(deps).self,
  }, { job, node, dryRun });
  console.log(json ? JSON.stringify(result, null, 2) : dispatchText(result));
  return result.outcome === 'refused' ? 1 : 0;
}

/** The real host guard reading: load average, the launch guard's file and the memory gate. */
function defaultReadHost(): ReturnType<NodesOffloadDeps['readHost']> {
  const runs = process.env['ASHLR_RUNS_DIR'] ?? join(homedir(), '.ashlr-runs');
  const file = readStableRegularFile(join(runs, 'queue', 'admission-ctl.json'), { anchorPath: runs, maxFileBytes: 64 * 1024, remainingBytes: 64 * 1024 });
  return { load: readHostLoad(), admission: parseAdmissionCtl(file.ok ? file.text : null), memory: readEngineAdmission() };
}

/** `phm nodes offload [--dry-run] [--json]` and `phm nodes offload on|off`. */
async function cmdNodesOffload(args: string[], deps: NodesViewDeps, readQueue: typeof readQueueOrder, probe: NodeProbe, offload: Partial<NodesOffloadDeps>): Promise<number> {
  if (args.includes('--help') || args.includes('-h')) { console.log(USAGE); return 0; }
  if (args.length === 1 && (args[0] === 'on' || args[0] === 'off')) {
    writeOffloadEnabled(args[0] === 'on');
    console.log(args[0] === 'on' ? 'Offload is on. Run `phm nodes offload --dry-run` to see what would move.' : 'Offload is off.');
    return 0;
  }
  let json = false, dryRun = false;
  for (const arg of args) {
    if (arg === '--json' && !json) json = true;
    else if (arg === '--dry-run' && !dryRun) dryRun = true;
    else { console.error(USAGE); return 2; }
  }
  const report = await readNodesOffload({ view: deps, probe, readQueue: () => readQueue(), readHost: defaultReadHost, readEnabled: readOffloadEnabled, ...offload }, { dryRun });
  console.log(json ? JSON.stringify(report, null, 2) : offloadText(report));
  return 0;
}

export async function cmdNodes(args: string[], deps: NodesCliDeps = defaultNodesViewDeps(), readQueue: typeof readQueueOrder = readQueueOrder, probe: NodeProbe = defaultNodeProbe, offload: Partial<NodesOffloadDeps> = {}, dispatch: Partial<NodeDispatchDeps> = {}): Promise<number> {
  if (args[0] === 'offload') return cmdNodesOffload(args.slice(1), deps, readQueue, probe, offload);
  if (args[0] === 'dispatch') return cmdNodesDispatch(args.slice(1), deps, readQueue, dispatch);
  if (args[0] === 'pool') return cmdNodesPool(args.slice(1), deps);
  if (args[0] === 'doctor') return cmdNodesDoctor(args.slice(1), deps, probe);
  if (args[0] === 'plan') return args.slice(1).some(a => a === '--help' || a === '-h') ? (console.log(USAGE), 0) : cmdNodesPlan(args.slice(1), deps, readQueue);
  let json = false, discover = false;
  let lane: string | null = null;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--help' || arg === '-h') { console.log(USAGE); return 0; }
    if (arg === '--json' && !json) json = true;
    else if (arg === '--discover' && !discover) discover = true;
    else if (arg === '--can-take' && lane === null && validCap(args[i + 1])) lane = args[++i]!;
    // --can-take=<lane> spells the same flag as --can-take <lane>, matching the
    // --flag=value form the node, org and pool parsers already take.
    else if (arg.startsWith('--can-take=') && lane === null && validCap(arg.slice('--can-take='.length))) lane = arg.slice('--can-take='.length);
    else { console.error(USAGE); return 2; }
  }
  const view = readNodesView(deps);
  const nodes = lane === null ? view.nodes : nodesThatCanTake(view, lane);
  const placement = lane === null ? null : chooseNodeForLane(view, lane);
  const discovered = discover ? view.nodes.filter(node => !node.joined) : [];
  // The self row's advertised agent-CLI caps get the same live file-presence
  // re-check join/status/list pay, so a cap whose binary is missing does not
  // read as ready on the fleet overview. Text only, like those annotations:
  // --json stays the pure view projection (the desktop Computers panel reads
  // it), and only this computer's rows are checked — a peer's binaries live
  // on that computer, where `phm nodes doctor` is the probe.
  const unverified = json ? undefined
    : selfUnverifiedCaps(view, caps => unverifiedCliCaps(caps, deps.cliBinaryDeps ?? {}));
  if (json) {
    console.log(JSON.stringify({ ...view, ...(discover ? { discovered } : {}), ...(lane === null ? {} : { canTake: lane, placement }), nodes }, null, 2));
    return 0;
  }
  const empty = lane === null ? 'No computers known.' : `No computer can take a ${lane} job now. Run \`phm nodes\` to see why.`;
  const choice = placement?.node ? [`Suggested computer: ${placement.node}. ${placement.explanation}`] : [];
  const only = lane === null && nodes.length === 1 && nodes[0]!.isSelf ? ['Only this computer.'] : [];
  const found = discover ? ['', discovered.length ? 'Not joined (on your Tailscale network):' : 'No computers waiting to join.',
    ...discovered.map(node => `${node.name} (${node.reachable === true ? 'online' : node.reachable === false ? 'offline' : 'unknown'}): ${node.joinCommand === null ? 'not joined; this computer has no node pool to join it' : `not joined. On ${node.name}, run: ${node.joinCommand}`}`)] : [];
  console.log([...choice, ...(nodes.length ? nodes.map(node => line(node, unverified)) : [empty]), ...found, ...only, ...view.reasons.map(reason => `note: ${reason}`)].join('\n'));
  return 0;
}
