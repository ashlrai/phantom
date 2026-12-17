/** `phm nodes [--json] [--can-take <lane>]`: one read-only row per known computer. Thin: core/fleet/nodes-view.ts does the work. */
import { validCap } from '../core/drive/nodes/state.js';
import { capSpellSuggestions } from '../core/drive/nodes/cap-suggest.js';
import { unverifiedCliCaps, type ProviderBinaryDeps } from '../core/drive/nodes/provider-binary.js';
import { isLocalModelCap } from '../core/local-runtime/omlx/models.js';
import { probeOmlxEndpoint, type OmlxEndpointDeps } from '../core/drive/nodes/local-model-caps.js';
import { readQueueOrder } from '../core/queue/order.js';
import { planNode, readNodesPlan, type NodesPlan } from '../core/fleet/nodes-plan.js';
import { defaultNodeProbe, doctorText, readNodesDoctor, type NodeProbe } from '../core/fleet/nodes-doctor.js';
import { offloadText, readNodesOffload, writeOffloadEnabled, readOffloadEnabled, type NodesOffloadDeps } from '../core/fleet/nodes-offload.js';
import { defaultRunsDir, dispatchNodeJob, planOnlyAdapter, type NodeDispatchDeps, type NodeDispatchResult } from '../core/fleet/nodes-dispatch.js';
import { UNKNOWN } from '../core/fleet/runtime-identity.js';
import { nodeHealthFacts, parityFacts } from '../core/fleet/node-health-types.js';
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
 * executable) — and the loopback oMLX endpoint deps the self-row
 * endpoint-down tag pays (fetch, timeoutMs, url), the same probe `phm node
 * lanes`, the join reply and contributor status run. Tests substitute
 * `executable` so no host binary is consulted and `omlxEndpoint.fetch` so
 * no host endpoint is dialed. */
export interface NodesCliDeps extends NodesViewDeps {
  cliBinaryDeps?: ProviderBinaryDeps;
  omlxEndpoint?: OmlxEndpointDeps;
}

const USAGE = `Usage: phm nodes [--json] [--discover] [--can-take <lane>]
       phm nodes pool [--json]
       phm nodes parity [--json]
       phm nodes plan [--json]
       phm nodes doctor [--node <name>] [--json]
       phm nodes offload [--dry-run] [--json]
       phm nodes offload on|off
       phm nodes dispatch <job-id> --node <name> [--dry-run] [--json]

One row per known computer: reachable or not, whether Phantom is running there,
free memory, CPU headroom, lanes, free slots, running jobs, open work its live
sessions could claim, the fenced work waiting behind cap, auth or decline
fences and a plain-words state.
Every row also names an advertised cap that looks like a misspelling of a
known lane ("cap suggestions claudee->claude") — the same pure vocabulary
check the join reply's capSuggestions runs; it reads only the advertised
names, so unlike the self-only checks below it is exact for peer rows too.
This computer's row also names advertised agent-CLI caps whose binary is not at
Phantom's checked install paths (unverified caps ...) — the same live check
phm node status/list re-run — and, when it advertises local-model caps while
the loopback oMLX endpoint refuses connections, "omlx endpoint down" — the
same probe 'phm node lanes' runs; a peer's caps and endpoint are checked on
that computer by phm nodes doctor, never against this machine. A computer whose advertised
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
and one total line such as "2 Macs, 11 free slots, 3 jobs running". Offload is known only for this Mac.
parity: missing installed apps, CLIs and verified sign-ins against the pool primary.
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
fix or an unknown line), whether this computer's advertised local-model caps
have a live oMLX endpoint (a proven-down loopback read is a fix line —
peers' endpoints live on their own machines), which ashlrai repo clones
exist and free disk. Fix
lines and the "ready for jobs" verdict cover advertised lanes only — a lane
the computer never advertised is listed but never counted as a gap; caveat
lines name unverified sign-ins, ready lanes left unadvertised, advertised caps
that look like misspellings of known lanes, and installed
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

function line(node: NodeRow, unverified?: ReadonlyMap<string, readonly string[]>, omlxEndpointDown = false): string {
  const missing = unverified?.get(node.name);
  // The fenced complement of open, in the same `fenced=N (kinds) needs caps`
  // vocabulary `phm node status` and an empty `pull` report: shown only as a
  // real count, so "open 0 | fenced 2 (caps) needs gh" reads a fenced queue
  // where "open 0" alone read an empty one.
  const fenced = node.fencedJobs;
  const fencedTag = typeof fenced === 'object' && fenced.jobs > 0 ? (() => {
    const kinds = [fenced.caps > 0 ? 'caps' : null, fenced.auth > 0 ? 'auth' : null,
      fenced.declined > 0 ? 'declined' : null].filter((c): c is string => c !== null);
    const needed = fenced.capsNeeded.length > 0 ? ` needs ${fenced.capsNeeded.join(',')}` : '';
    // capsLanePlan names the local-model caps capsNeeded excludes — the lane
    // plan owns them, so the fix is `phm node lanes`, not a --caps rejoin.
    const lanePlan = fenced.capsLanePlan !== undefined && fenced.capsLanePlan.length > 0
      ? `; local-model caps ${fenced.capsLanePlan.join(',')} — \`phm node lanes\`` : '';
    // capsVersion names the build caps capsNeeded excludes the same way —
    // the node must run that phm build, which no --caps rejoin advertises.
    const version = fenced.capsVersion !== undefined && fenced.capsVersion.length > 0
      ? `; build caps ${fenced.capsVersion.join(',')} — \`phm node self-update\`` : '';
    return `fenced ${fenced.jobs}${kinds.length ? ` (${kinds.join(', ')})` : ''}${needed}${lanePlan}${version}`;
  })() : null;
  return [
    `${node.name}${node.isSelf ? ' (this computer)' : ''}: ${node.state}`,
    ...(node.health ? [`reachability ${node.reachable === true ? 'online' : node.reachable === false ? 'offline' : UNKNOWN}`] : []),
    `memory free ${unknownOr(node.freeMemoryBytes, bytes => `${(bytes / 1024 ** 3).toFixed(1)} GB`)}`,
    `disk free ${unknownOr(node.diskFreeBytes, bytes => `${(bytes / 1024 ** 3).toFixed(1)} GB`)}`,
    `CPU free ${unknownOr(node.cpuHeadroomPercent, percent => `${percent}%`)}`,
    `lanes ${unknownOr(node.lanes, lanes => lanes.join(',') || 'none')}`,
    // Advertised caps that near-miss a known lane spelling — the same pure
    // vocabulary check the join reply's capSuggestions and `phm node status`'s
    // cap-suggest= clause run. It reads only the advertised names, so unlike
    // the self-only machine checks it is exact for peer rows too: a peer's
    // typo'd cap claims a lane no job requires on that computer, and this
    // machine's binary probes could never see it.
    ...(() => {
      if (node.lanes === UNKNOWN) return [];
      const pairs = Object.entries(capSpellSuggestions(node.lanes)).map(([typed, fix]) => `${typed}->${fix}`);
      return pairs.length === 0 ? [] : [`cap suggestions ${pairs.join(',')}`];
    })(),
    // This computer's advertised agent-CLI caps re-checked against the
    // binaries actually present — the join's unverifiedCaps warning is a
    // one-shot reply, so without this tag a cap installed nowhere would read
    // as ready on the fleet overview forever. A miss means "not at an
    // allowlisted path", never proof the lane is unservable.
    ...(missing !== undefined && missing.length > 0 ? [`unverified caps ${missing.join(',')}`] : []),
    // This computer's advertised local-model caps re-checked against the
    // loopback oMLX endpoint — the same live probe `phm node lanes`, the
    // join reply and `phm node status`/`list` pay. Caps are join-time state
    // and `omlx serve` can stop long after the join, so without this tag a
    // node claiming omlx compute nothing can serve would read ready on the
    // fleet overview forever. 'down' is the proven verdict (nothing
    // listening); 'up', 'unknown' and an unrun probe add nothing — unknown
    // stays unknown. Only this computer's row is checked: a peer's
    // endpoint is loopback on that machine, which no read here can reach —
    // its own status/doctor owns that evidence.
    ...(node.isSelf && omlxEndpointDown && node.lanes !== UNKNOWN && node.lanes.some(isLocalModelCap) ? ['omlx endpoint down'] : []),
    // Only a gh-advertising computer has a verdict to report; everyone else's
    // row stays as quiet as before.
    ...(Array.isArray(node.lanes) && node.lanes.includes('gh') ? [`gh auth ${node.auth}`] : []),
    // The advertised build drifted from this machine's running phm — the same
    // verdict `phm node status` annotates and `phm node self-update` plans a
    // rejoin for. drift is set only for a confirmed different build, so the
    // tag names the advertised version beside the verdict; a current,
    // unreported or unmeasurable build adds nothing, keeping same-build rows
    // quiet. A fleet operator reads this as "which computers need a rejoin".
    ...(node.phmVersion && (node.drift || node.health) ? [`phm ${node.phmVersion}${node.drift ? ` ${node.drift}` : ''}`] : []),
    // The plan's slot rule, not the raw advertisement: an offline, not-running
    // or held computer reads 0 and an unconfirmed one reads unknown, the same
    // number `phm nodes plan` suggests and `phm nodes pool` totals.
    `free slots ${unknownOr(planNode(node).suggested_slots, String)}`,
    `jobs ${unknownOr(node.jobsRunning, jobs => String(jobs.length))}`,
    ...(node.health ? [`used slots ${unknownOr(node.jobsRunning, jobs => String(jobs.length))}`] : []),
    // Open work this computer's live sessions could claim — shown only as a
    // real count: "open unknown" on every peer row the registry cannot see
    // would be noise, and a machine with no live session has nothing to
    // report, not a verified zero.
    ...(typeof node.openJobs === 'number' ? [`open ${node.openJobs}`] : []),
    ...(fencedTag === null ? [] : [fencedTag]),
    ...(node.health ? nodeHealthFacts(node.health) : []),
  ].join(' | ');
}

const slotWords = (slots: number | 'unknown'): string => (slots === 'unknown' ? 'slots unknown' : `${slots} ${slots === 1 ? 'slot' : 'slots'}`);

function planText(plan: NodesPlan): string {
  const rows = plan.nodes.map(n => `${n.online === true ? '●' : n.online === false ? '○' : '?'} ${n.name}: ${slotWords(n.suggested_slots)} | ${n.why}`);
  const jobs = plan.assignable.length ? plan.assignable.map(a => `${a.job} -> ${a.node}`) : [plan.unassigned === 'unknown' ? 'Queued jobs unknown.' : 'No queued job fits a computer now.'];
  const waiting = plan.unassigned_reasons.map(u => `waiting: ${u.jobs} ${u.lane} ${u.jobs === 1 ? 'job' : 'jobs'} (${u.why})`);
  return [...rows, '', ...jobs, ...waiting, ...plan.reasons.map(reason => `note: ${reason}`)].join('\n');
}

/** The `phm nodes` subcommands that only read state — the view, plan, doctor
 * and pool reports all carry `readOnly: true` on their --json replies, the
 * same marker the sibling fleet read reports set, so a consumer tells a
 * report from an actionable reply without a verb table. `offload` can write
 * the setting or record move events and `dispatch` hands work to another
 * computer, so their replies stay unmarked. */
const READ_ONLY_COMMANDS = new Set(['nodes', 'plan', 'doctor', 'pool', 'parity']);

/** Argument-shape failures: exit 2. Under --json the caller gets the same error
 * envelope `phm node` emits — {"schemaVersion":1,"command","error":{"code",
 * "message","fix"}} on stdout — so an agent scripting the computers view never
 * parses prose on stderr. Text mode keeps the full usage block on stderr. argv
 * alone proves --json intent: a standalone --json token can never be a flag
 * value, because valued flags refuse '-' led tokens. */
function nodesUsage(json: boolean, command: string, message: string): number {
  if (json) console.log(JSON.stringify({ schemaVersion: 1, command,
    ...(READ_ONLY_COMMANDS.has(command) ? { readOnly: true } : {}),
    error: { code: 'usage', message, fix: 'Run: phm nodes --help' } }));
  else console.error(USAGE);
  return 2;
}

/** Strict argv parse for the read subcommands. spec.flag names boolean flags
 * (besides --json, which is always allowed); spec.value names flags that take
 * the next token. The first refusal names the argument that broke the shape. */
function parseNodesArgs(args: string[], display: string, spec: { flag?: string[]; value?: string[]; positional?: boolean }):
    { json: boolean; flags: Map<string, string>; positional: string[]; error: string | null } {
  const json = args.includes('--json');
  const switches = new Set(spec.flag ?? []);
  const valued = new Set(spec.value ?? []);
  const flags = new Map<string, string>();
  const positional: string[] = [];
  const refuse = (error: string) => ({ json, flags, positional, error });
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--json' || switches.has(arg)) {
      if (flags.has(arg)) return refuse(`${arg} was given twice.`);
      flags.set(arg, ''); continue;
    }
    // --flag=<value> spells the same valued flag as --flag <value> — the form
    // the node, org and pool parsers already take.
    const eq = arg.indexOf('=');
    if (arg.startsWith('--') && eq > 0 && valued.has(arg.slice(0, eq))) {
      const name = arg.slice(0, eq);
      if (flags.has(name)) return refuse(`${name} was given twice.`);
      if (eq === arg.length - 1) return refuse(`${name} needs a value.`);
      flags.set(name, arg.slice(eq + 1)); continue;
    }
    if (valued.has(arg)) {
      if (flags.has(arg)) return refuse(`${arg} was given twice.`);
      const value = args[i + 1];
      if (!value || value.startsWith('-')) return refuse(`${arg} needs a value.`);
      flags.set(arg, value); i++; continue;
    }
    if (spec.positional && !arg.startsWith('-')) { positional.push(arg); continue; }
    return refuse(arg.startsWith('-')
      ? `Unknown argument '${arg}' for '${display}'.`
      : `Unexpected argument '${arg}'.`);
  }
  return { json, flags, positional, error: null };
}

/** `phm nodes plan [--json]`: read only; plans and never launches, moves or stops anything. */
async function cmdNodesPlan(args: string[], deps: NodesViewDeps, readQueue: typeof readQueueOrder): Promise<number> {
  const parsed = parseNodesArgs(args, 'phm nodes plan', {});
  if (parsed.error) return nodesUsage(parsed.json, 'plan', parsed.error);
  const plan = await readNodesPlan({ view: deps, readQueue: () => readQueue() });
  console.log(parsed.json ? JSON.stringify(plan, null, 2) : planText(plan));
  return 0;
}

/** `phm nodes doctor [--node <name>] [--json]`: read only readiness check per joined computer. */
async function cmdNodesDoctor(args: string[], deps: NodesCliDeps, probe: NodeProbe): Promise<number> {
  const parsed = parseNodesArgs(args, 'phm nodes doctor', { value: ['--node'] });
  if (parsed.error) return nodesUsage(parsed.json, 'doctor', parsed.error);
  const node = parsed.flags.get('--node');
  const report = await readNodesDoctor({ view: deps, probe, omlxEndpoint: deps.omlxEndpoint }, node);
  if (node !== undefined && !report.nodes.length) {
    const message = `No computer named ${node}.`;
    // doctor only reads, so even this refusal keeps the read-only marker the
    // report and the usage envelopes carry.
    if (parsed.json) console.log(JSON.stringify({ schemaVersion: 1, command: 'doctor', readOnly: true,
      error: { code: 'not-found', message, fix: 'Run: phm nodes to list them.' } }));
    else console.error(`${message} Run \`phm nodes\` to list them.`);
    return 1;
  }
  console.log(parsed.json ? JSON.stringify(report, null, 2) : doctorText(report));
  return 0;
}

/** `phm nodes pool [--json]`: read only; the joined Macs as one pool. */
function cmdNodesPool(args: string[], deps: NodesViewDeps): number {
  const parsed = parseNodesArgs(args, 'phm nodes pool', {});
  if (parsed.error) return nodesUsage(parsed.json, 'pool', parsed.error);
  const pool = readNodesPool({ view: deps });
  console.log(parsed.json ? JSON.stringify(pool, null, 2) : poolText(pool));
  return 0;
}

function cmdNodesParity(args: string[], deps: NodesViewDeps): number {
  const { json, error } = parseNodesArgs(args, 'nodes parity', {});
  if (error) return nodesUsage(json, 'parity', error);
  const view = readNodesView(deps);
  const baseline = view.baseline ?? null;
  const nodes = view.nodes.filter(node => node.joined).map(node => ({ name: node.name, reachable: node.reachable,
    sampledAt: node.health?.sampledAt ?? null, stale: node.health?.stale ?? null,
    phmVersion: node.phmVersion ?? null, drift: node.drift ?? null, missing: node.health?.parity ?? null }));
  if (json) console.log(JSON.stringify({ schema: 'phantom.nodes-parity.v1', schemaVersion: 1, readOnly: true,
    asOf: view.asOf, baseline, nodes, reasons: view.reasons }, null, 2));
  else console.log([`Parity against ${baseline?.name ?? 'primary unavailable'}`, ...nodes.map(node => {
    const facts = parityFacts(node.missing);
    return [node.name, ...(node.phmVersion ? [`phm ${node.phmVersion}${node.drift ? ` ${node.drift}` : ''}`] : []),
      ...(facts.length ? facts : ['Apps, CLIs and sign-ins match']),
      ...(node.stale ? [`last sample ${node.sampledAt} (stale)`] : [])].join(' | ');
  })].join('\n'));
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
  const parsed = parseNodesArgs(args, 'phm nodes dispatch', { flag: ['--dry-run'], value: ['--node'], positional: true });
  if (parsed.error) return nodesUsage(parsed.json, 'dispatch', parsed.error);
  const { json, flags, positional } = parsed;
  const dryRun = flags.has('--dry-run');
  const node = flags.get('--node');
  const job = positional.length === 1 ? positional[0]! : undefined;
  if (job === undefined) return nodesUsage(json, 'dispatch', positional.length ? 'dispatch takes exactly one job id.' : 'dispatch needs a job id.');
  if (node === undefined) return nodesUsage(json, 'dispatch', 'dispatch needs --node <name>.');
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
  const json = args.includes('--json');
  if (args[0] === 'on' || args[0] === 'off') {
    if (args.length !== 1) return nodesUsage(json, 'offload', `Unexpected argument '${args[1]}'.`);
    try { writeOffloadEnabled(args[0] === 'on'); }
    catch { console.error('Could not save the offload setting; check that the Phantom state directory is writable.'); return 1; }
    console.log(args[0] === 'on' ? 'Offload is on. Run `phm nodes offload --dry-run` to see what would move.' : 'Offload is off.');
    return 0;
  }
  if (args[0] !== undefined && !args[0].startsWith('-')) return nodesUsage(json, 'offload', `Unknown offload command '${args[0]}'.`);
  const parsed = parseNodesArgs(args, 'phm nodes offload', { flag: ['--dry-run'] });
  if (parsed.error) return nodesUsage(parsed.json, 'offload', parsed.error);
  const report = await readNodesOffload({ view: deps, probe, readQueue: () => readQueue(), readHost: defaultReadHost, readEnabled: readOffloadEnabled, ...offload }, { dryRun: parsed.flags.has('--dry-run') });
  console.log(parsed.json ? JSON.stringify(report, null, 2) : offloadText(report));
  return 0;
}

/** `phm nodes [--json] [--discover] [--can-take <lane>]`: the computers view itself. */
async function cmdNodesView(args: string[], deps: NodesCliDeps): Promise<number> {
  const parsed = parseNodesArgs(args, 'phm nodes', { flag: ['--discover'], value: ['--can-take'] });
  if (parsed.error) return nodesUsage(parsed.json, 'nodes', parsed.error);
  const { json, flags } = parsed;
  const laneArg = flags.get('--can-take');
  let lane: string | null = null;
  if (laneArg !== undefined) {
    if (!validCap(laneArg)) return nodesUsage(json, 'nodes',
      `--can-take takes one lane capability name (lowercase, like claude or codex).`);
    lane = laneArg;
  }
  const discover = flags.has('--discover');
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
  // The self row's advertised local-model caps get the same loopback
  // endpoint re-check `phm node lanes`, the join reply and `phm node
  // status`/`list` pay: 'down' means the advertised caps cannot serve jobs
  // until `omlx serve` runs — the dishonest-capacity verdict the other
  // annotations name for a missing binary or dead sign-in. The probe is
  // paid once, only when a self row actually advertises a local-model cap
  // and only in text mode — --json stays the pure view projection (the
  // desktop Computers panel reads it). Peers are never probed: their
  // endpoint is loopback on their own machine. A probe that cannot run
  // degrades to no tag — unknown stays unknown, never a guessed verdict.
  let omlxEndpointDown = false;
  if (!json && view.nodes.some(node => node.isSelf && node.lanes !== UNKNOWN && node.lanes.some(isLocalModelCap))) {
    try { omlxEndpointDown = (await probeOmlxEndpoint(deps.omlxEndpoint)) === 'down'; } catch { /* annotation only */ }
  }
  if (json) {
    console.log(JSON.stringify({ ...view, ...(discover ? { discovered } : {}), ...(lane === null ? {} : { canTake: lane, placement }), nodes }, null, 2));
    return 0;
  }
  // `view.nodes` always carries this computer — buildNodesView seeds self — so
  // the lane-less overview can never render an empty list; only `--can-take`
  // <lane> leaves `nodes` empty, which is the one case `empty` covers.
  const empty = lane === null ? null : `No computer can take a ${lane} job now. Run \`phm nodes\` to see why.`;
  const choice = placement?.node ? [`Suggested computer: ${placement.node}. ${placement.explanation}`] : [];
  // --discover already prints every unjoined computer under "Not joined" with
  // the command that joins it; leaving those rows in the fleet list too would
  // print the same machine twice — once as a row of unknowns, once as the
  // actionable step. The main list keeps joined computers only in that mode;
  // --json `nodes` still carries every known computer (the desktop Computers
  // panel renders the unjoined rows grey from it). `only` keeps counting every
  // known computer, so "Only this computer." never prints beside a "Not joined"
  // list that names others.
  const shown = discover ? nodes.filter(node => node.joined) : nodes;
  const only = lane === null && nodes.length === 1 && nodes[0]!.isSelf ? ['Only this computer.'] : [];
  // An offline computer's state words already carry its last sighting
  // ("offline since <clock>") — the same line its fleet row would show — so
  // the discover line keeps it rather than a bare "(offline)" that reads as
  // if it just dropped. `state` is offline-prefixed by construction for
  // reachable === false (nodes-view.ts builds it in the offline branch);
  // online and unknown keep their parenthetical reachability.
  const found = discover ? ['', discovered.length ? 'Not joined (on your Tailscale network):' : 'No computers waiting to join.',
    ...discovered.map(node => {
      const reach = node.reachable === true ? 'online' : node.reachable === false ? node.state : 'unknown';
      return `${node.name} (${reach}): ${node.joinCommand === null ? 'not joined; this computer has no node pool to join it' : `not joined. On ${node.name}, run: ${node.joinCommand}`}`;
    })] : [];
  console.log([...choice, ...(shown.length ? shown.map(node => line(node, unverified, omlxEndpointDown)) : empty ? [empty] : []), ...found, ...only, ...view.reasons.map(reason => `note: ${reason}`)].join('\n'));
  return 0;
}

export async function cmdNodes(args: string[], deps: NodesCliDeps = defaultNodesViewDeps(), readQueue: typeof readQueueOrder = readQueueOrder, probe: NodeProbe = defaultNodeProbe, offload: Partial<NodesOffloadDeps> = {}, dispatch: Partial<NodeDispatchDeps> = {}): Promise<number> {
  if (args.includes('--help') || args.includes('-h')) { console.log(USAGE); return 0; }
  const json = args.includes('--json');
  if (args[0] === 'offload') return cmdNodesOffload(args.slice(1), deps, readQueue, probe, offload);
  if (args[0] === 'dispatch') return cmdNodesDispatch(args.slice(1), deps, readQueue, dispatch);
  if (args[0] === 'parity') return cmdNodesParity(args.slice(1), deps);
  if (args[0] === 'pool') return cmdNodesPool(args.slice(1), deps);
  if (args[0] === 'doctor') return cmdNodesDoctor(args.slice(1), deps, probe);
  if (args[0] === 'plan') return cmdNodesPlan(args.slice(1), deps, readQueue);
  if (args[0] !== undefined && !args[0].startsWith('-')) return nodesUsage(json, 'nodes', `Unknown nodes command '${args[0]}'.`);
  return cmdNodesView(args, deps);
}
