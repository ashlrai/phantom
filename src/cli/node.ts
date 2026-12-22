import { NODE_FLEET_USAGE, NODE_FLEET_VERBS, nodeFleetVerbUsage, nodeReplicaUsage } from './node-fleet-usage.js';
import type { NodeFleetDeps } from './node-fleet.js';
import { hasNodeWatchFlag } from './node-watch.js';
import { didYouMeanSubcommand } from './errors.js';

/** `bootstrap` is planning only: no provisioning, host inspection, credentials, or registry I/O.
 * The other verbs (see node-fleet.ts) are the local node registry, router and job leases.
 */
export function nodeBootstrapPlan() {
  return {
    schemaVersion: 1,
    dryRun: true,
    executable: false,
    registry: { status: 'stub', dependency: 'RQ-DRIVER-NODES-1-LEASE' },
    template: 'contrib/nodes/lima/phantom-node.yaml',
    steps: [
      'Check MEMORY P0: reserve at least 30% host RAM after guest RAM and measured overhead; refuse stale or unknown capacity.',
      'Check disk: reserve the full 40 GiB guest disk plus image/cache space while keeping at least 20 GB host free; keep 20 GB guest free before jobs.',
      'Validate the template with limactl validate in a dedicated, clean LIMA_HOME; inspect the effective configuration for host mounts and overrides.',
      'After capacity checks, manually create one persistent Linux VM per node; no VM is created by this command.',
      'Install a reviewed Phantom build and Node >=22.15.0 inside the guest; transfer only reviewed source, never host auth files or secrets.',
      'Complete supported vendor device-code login inside the guest via RQ-PHM-CONNECT-WIZARD; unsupported vendors remain disconnected. Never touch host ~/.codex.',
      'Registry join (STUB): submit node identity, Linux architecture, capabilities and available capacity to the NODES-1 registry through its approved enrollment flow.',
      'Lease handshake (STUB): await registry acceptance, obtain a fenced lease and publish heartbeats; advertise ready only after acceptance and health checks.',
      'Before each job recheck capacity and lease validity; on Stop, expired lease or lost registry connectivity, stop admission and fence running work. Never self-renew offline.',
    ],
  } as const;
}

const USAGE = 'Usage: phm node bootstrap --dry-run [--json]';

const NODE_POOL_HEADER = 'Multi-Mac pool (explicit team SSH aliases only):';
const NODE_HELP_POINTER = 'All node commands: phm node --help';

/** The non-fleet node commands, one line each, exactly as `phm node --help`
 * lists them. Per-verb help shows only the matching lines, so the two can
 * never drift apart. */
const NODE_EXTRA_USAGE = `phm node pool --role primary|backup --node <id> --owner <scope> --primary <alias> --backup <alias> --json
phm node join [--node <id>] --owner <scope> --primary <alias> --backup <alias> --json
phm node join --json (repeat on an already configured Mac)
phm node watch [--once] --json
phm node worker --runner /absolute/host-owned-runner [--light] --json
phm node run-once [--json] < request.json (reviewed runner stdin endpoint)
phm node light restock [--apply] --json (bounded muse slice; preview by default)
phm node light status --json (observed completions)
phm node light run (fixed recipe runner stdin protocol)
phm node rpc --json (SSH stdin endpoint)
phm node lanes [--init] [--json] (local oMLX lane plan: model pick, caps, backoff; --init writes the starter local-lanes.json)
phm node capacity [--node <id>] [--out <file>] [--previous <file>] [--json] (measured agents runnable now per harness)
phm node readiness [--json] [--write] (versioned readiness snapshot: grants, pool CLI versions, capacity, blockers; --write saves ~/.ashlr/node/readiness.json)
phm node measure [--json] (print the measured --capacity sample for phm node beat)
phm node task-digest --task-part <text> [--task-part <text>...] | --task-file <path>|- [--json] (print the --task-sha256 digest for embedded task text)
phm node route (--capacity <file> | --capacity-dir <dir>)... --costs <file> --jobs <file> [--outcomes <file>] [--outcomes-ledger] [--runs-dir <dir>] [--nodes <file>] [--exhausted <provider[,provider]>] [--json] (node, provider, model scoring; --outcomes-ledger derives lane merge tallies from metrics/jobs.jsonl)
phm node self-update [--owner <scope>] [--target <x.y.z>] [--json] (plan only: per-node phm version drift)
phm node bridge [--owner <scope>] [--apply] [--json] (ready.tsv rows that would offload to nodes and why; dry run by default)
phm node contributor [join|status|leave] [--json] (planned public compute enrollment; broker not deployed — prints the plan and today's real paths)`;

/** Usage lines for the given extra verbs, in command-list order. */
function extraUsageLines(...verbs: string[]): string {
  return NODE_EXTRA_USAGE.split('\n')
    .filter(line => verbs.some(verb => line.startsWith(`phm node ${verb} `)))
    .join('\n');
}

/** The pool enrollment cluster: config, join, watch, worker and the runner
 * stdin endpoints — the commands a multi-Mac setup runs together. */
const NODE_POOL_USAGE = `${NODE_POOL_HEADER}\n${extraUsageLines('pool', 'join', 'watch', 'worker', 'run-once', 'rpc')}`;

/** True for either spelling of a pool-enrollment alias flag: `--primary x`
 * and `--primary=x` (the pool flag parser takes both). */
const poolJoinFlag = (a: string) =>
  a === '--primary' || a.startsWith('--primary=') || a === '--backup' || a.startsWith('--backup=');

/**
 * Help scoped to the verb the user asked about, so `phm node join --help`
 * leads with join's usage instead of the whole command list. Returns null for
 * bare or unknown verbs, which keep the full list. Usage texts that live in
 * the delegated modules are imported lazily: `phm node --help` itself never
 * loads them.
 */
async function scopedNodeHelp(
  verb: string | undefined,
  args: string[],
  fleetVerb: (typeof NODE_FLEET_VERBS)[number] | undefined,
): Promise<string | null> {
  if (!verb || verb.startsWith('-')) return null;
  const pointer = `\n\n${NODE_HELP_POINTER}`;
  if (verb === 'join' && args.some(poolJoinFlag)) {
    return `${NODE_POOL_USAGE}${pointer}`;
  }
  if (fleetVerb) {
    const usage = nodeFleetVerbUsage(fleetVerb);
    if (usage) return `${usage}${pointer}`;
  }
  switch (verb) {
    case 'bootstrap':
      return `${USAGE}\nbootstrap is a planning stub: no VM creation, login, or registry calls.${pointer}`;
    case 'capacity':
    case 'route':
      return `${(await import('./node-capacity.js')).NODE_CAPACITY_USAGE}${pointer}`;
    case 'readiness':
      return `${(await import('./node-readiness.js')).NODE_READINESS_USAGE}\nRead-only by default; --write saves the snapshot atomically to ~/.ashlr/node/readiness.json. Advisory only: never changes admission, leases or authority.${pointer}`;
    case 'measure':
      return `${(await import('./node-measure.js')).NODE_MEASURE_USAGE}${pointer}`;
    case 'task-digest':
      return `${(await import('./node-task-digest.js')).NODE_TASK_DIGEST_USAGE}${pointer}`;
    case 'self-update':
      return `${(await import('./node-self-update.js')).SELF_UPDATE_USAGE}${pointer}`;
    case 'pool':
    case 'watch':
    case 'worker':
    case 'run-once':
    case 'rpc':
      return `${NODE_POOL_USAGE}${pointer}`;
    case 'replica': {
      // Not a pool-enrollment verb: it reads or refreshes this computer's
      // read-only copy of the fleet leader's state, so it gets its own two
      // usage lines rather than the whole pool cluster. If those lines ever
      // leave the fleet block, fall back to the full command list.
      const usage = nodeReplicaUsage();
      if (!usage) return null;
      return `${usage}\nstatus reports the snapshot's source and freshness; sync refreshes it from the leader over SSH (--leader saves the alias). It never imports authority or changes node admission.${pointer}`;
    }
    case 'light':
    case 'lanes':
      return `${extraUsageLines(verb)}${pointer}`;
    default:
      return null;
  }
}

export async function cmdNode(args: string[], deps: NodeFleetDeps = {}): Promise<number> {
  if (args[0] === 'run-once' && !args.includes('--help') && !args.includes('-h')) {
    return (await import('./node-run-once.js')).cmdNodeRunOnce(args.slice(1));
  }
  if (args[0] === 'light' && !args.includes('--help') && !args.includes('-h')) {
    return (await import('./node-light.js')).cmdNodeLight(args.slice(1));
  }
  // Only first pool enrollment (`--primary`/`--backup`) must bypass the
  // standalone parser: neither is a node-fleet flag, and `--backup` has no
  // standalone meaning at all, so either one alone still means pool
  // enrollment — route it there for the real alias check instead of the
  // standalone parser's "flag not supported". Every other join form — bare,
  // --json-only or explicit — reaches cmdNodeFleet, which delegates to the
  // pool only when a pool config exists and otherwise answers with the
  // standalone registry's own usage error.
  if (!args.includes('--help') && !args.includes('-h') &&
      (['pool', 'rpc', 'watch', 'worker', 'replica'].includes(args[0] ?? '') || (args[0] === 'join' && args.some(poolJoinFlag)))) {
    return (await import('./node-pool.js')).cmdNodePool(args[0]!, args.slice(1));
  }
  if ((args[0] === 'capacity' || args[0] === 'route') && !args.includes('--help') && !args.includes('-h')) {
    const m = await import('./node-capacity.js');
    return args[0] === 'capacity' ? m.cmdNodeCapacity(args.slice(1)) : m.cmdNodeRoute(args.slice(1));
  }
  if (args[0] === 'readiness' && !args.includes('--help') && !args.includes('-h')) {
    return (await import('./node-readiness.js')).cmdNodeReadiness(args.slice(1));
  }
  if (args[0] === 'measure' && !args.includes('--help') && !args.includes('-h')) {
    return (await import('./node-measure.js')).cmdNodeMeasure(args.slice(1));
  }
  if (args[0] === 'task-digest' && !args.includes('--help') && !args.includes('-h')) {
    return (await import('./node-task-digest.js')).cmdNodeTaskDigest(args.slice(1));
  }
  if (args[0] === 'self-update' && !args.includes('--help') && !args.includes('-h')) {
    return (await import('./node-self-update.js')).cmdNodeSelfUpdate(args.slice(1));
  }
  if (args[0] === 'lanes' && !args.includes('--help') && !args.includes('-h')) {
    const flags = args.slice(1);
    // `node lanes` reads the lane plan — the config, the loopback endpoint
    // and cli probes, the node records — and writes nothing; `--init` alone
    // mutates (it writes local-lanes.json). The read-only invocation carries
    // the sibling verbs' `readOnly: true` marker on both envelopes so a
    // --json consumer tells a report from an actionable reply without a verb
    // table; --init stays unmarked, the same boundary `light restock --apply`
    // draws — a doubled --init is still a write-intent invocation.
    const readOnly = !flags.includes('--init');
    const count = (flag: string) => flags.filter(a => a === flag).length;
    if (flags.some(a => a !== '--json' && a !== '--init') || count('--json') > 1 || count('--init') > 1) {
      const lanesUsage = 'Usage: phm node lanes [--init] [--json]';
      if (args.includes('--json')) console.log(JSON.stringify({ schemaVersion: 1, command: 'lanes',
        ...(readOnly ? { readOnly: true } : {}),
        error: { code: 'usage', message: lanesUsage, fix: 'Run: phm node --help' } }));
      else console.error(lanesUsage);
      return 2;
    }
    const doInit = count('--init') === 1;
    const { initLocalLaneConfig, localLaneInitCommand, localLaneInitHint, localLanePlan, localLaneConfigPath, probeOmlxCli, probeOmlxEndpoint, omlxEndpointFix, OMLX_ENDPOINT_URL } = await import('../core/drive/nodes/local-model-caps.js');
    const { localLaneNodeReports } = await import('./node-fleet.js');
    const laneDeps = deps.localLanes;
    // --init writes the starter config first, then the same probe reports the
    // plan it produces — one command takes a local-model machine from "no
    // config" to "here is the model and caps you now advertise".
    const init = doInit ? initLocalLaneConfig({ configPath: laneDeps?.configPath }) : null;
    const probe = localLanePlan(laneDeps);
    const configPath = laneDeps?.configPath ?? localLaneConfigPath();
    // The plan is deliberately ambient-free, so a config written before the
    // server runs — `--init` included — still advertises caps. When it would,
    // check the endpoint the omlx-chat pack actually calls and report what it
    // could prove: the advertised caps are unbacked capacity until `omlx
    // serve` answers, and this command is where that gap becomes visible.
    const endpoint = probe.plan.caps.length > 0 ? await probeOmlxEndpoint(laneDeps?.endpoint) : null;
    // A proven-down endpoint's fix depends on whether the `omlx` CLI itself
    // resolves: absent, `omlx serve` cannot be the whole remedy — the
    // commissioning install has to run first. Probed only on 'down', the one
    // verdict whose wording it refines; a failed check marks nothing.
    let cli: ReturnType<typeof probeOmlxCli> | undefined;
    if (endpoint === 'down') { try { cli = probeOmlxCli(laneDeps?.cli); } catch { /* annotation only */ } }
    // Caps are join-time state: a node that joined before local-lanes.json
    // changed keeps stale lane caps until it re-joins — and a watch-held
    // session never re-derives them — so the plan alone cannot say whether
    // the advertisement is current. The registry check names each live node
    // whose advertised local caps differ, with the leave+join that refreshes
    // them, and — when the plan produces caps but no live node record exists
    // — the join that would carry them; a pool machine reports nothing.
    const laneReport = await localLaneNodeReports(probe.plan, deps);
    const laneNodes = laneReport.nodes;
    // `localLaneInit` names the `--init` this verb itself runs when the plan
    // is held only by an absent local-lanes.json — the same field the join
    // reply and contributor status carry for the identical state, so a
    // --json consumer reads the runnable remediation off the report instead
    // of parsing the backoffReason prose or knowing the verb table. Text mode
    // already prints it through localLaneInitHint on the caps line; --init
    // itself leaves the field absent because the written config no longer
    // reads as absent (and a failed write still names the retry).
    const laneInit = localLaneInitCommand(probe);
    const out: Record<string, unknown> = { schemaVersion: 1, command: 'lanes', ...(readOnly ? { readOnly: true } : {}), configPath, ...(init ? { init } : {}),
      ...(laneInit === null ? {} : { localLaneInit: laneInit }),
      ...(endpoint === null ? {} : { endpoint, ...(cli === undefined ? {} : { cli }) }), ...probe,
      ...(laneNodes.length > 0 ? { nodes: laneNodes } : {}),
      ...(laneReport.joins.length > 0 ? { joins: laneReport.joins } : {}) };
    if (args.includes('--json')) { console.log(JSON.stringify(out)); return init?.status === 'error' ? 1 : 0; }
    if (init) {
      // --init writes only the enable file; whether this machine serves lane
      // caps is the plan's call, printed on the caps line below. Claiming the
      // planner picks model and slots unconditionally would contradict that
      // line on a platform oMLX cannot run on or a host whose RAM/headroom
      // holds the lane, so the pick is named only when the plan made one.
      const picked = probe.plan.caps.length > 0;
      console.log(init.status === 'written'
        ? `init: wrote ${init.path} — local lanes enabled${picked
            ? '; the planner picks model and slots from this machine.'
            : '; the plan below reports what this machine serves.'}`
        : init.status === 'exists'
          ? `init: ${init.path} already exists — left unchanged.`
          : `init: could not write ${init.path}: ${init.error}`);
    }
    const p = probe.plan;
    console.log(`config: ${probe.config ? `enabled=${probe.config.enabled}` : probe.configError ? `invalid (${probe.configError})` : `absent (${configPath})`}`);
    console.log(`ram: ${(p.ramBytes / 1024 ** 3).toFixed(0)} GB, envelope ${(p.budgetBytes / 1024 ** 3).toFixed(1)} GB`);
    if (p.model) console.log(`model: ${p.model.id} (${p.model.repo}) ctx=${p.model.servedContext} tiers=${p.model.tiers.join('+') || 'none'} slots=${p.slots}`);
    console.log(`caps: ${p.suggestedCaps || 'none'}${p.backoff ? ` — held: ${p.backoffReason}${localLaneInitHint(probe)}` : ''}`);
    if (endpoint !== null) {
      const host = new URL(OMLX_ENDPOINT_URL).host;
      console.log(endpoint === 'up'
        ? `endpoint: oMLX answered on ${host}`
        : endpoint === 'down'
          ? `endpoint: no oMLX server answered on ${host} — the advertised omlx caps cannot serve jobs ${omlxEndpointFix(cli)} (docs/OMLX-SMALL-MACS.md)`
          : `endpoint: unknown — the ${host} check did not complete; the advertised omlx caps stay unverified until \`omlx serve\` answers (docs/OMLX-SMALL-MACS.md)`);
    }
    for (const r of p.rejected) console.log(`  rejected ${r.id}: ${r.reason}`);
    // A live node whose advertised local caps differ from the plan needs a
    // re-join — caps never refresh on a beat — so each mismatch names the
    // leave+join pair that brings the advertisement current.
    for (const n of laneNodes) {
      const advertised = n.advertised.length ? n.advertised.join(', ') : 'no local-model caps';
      console.log(n.state === 'differs'
        ? `node ${n.nodeId}: advertises ${advertised}; the plan now produces ${n.planned.join(', ')}. Caps change only at join — refresh the advertisement:`
        : `node ${n.nodeId}: still advertises ${advertised} but the lane plan produces none (${n.reason ?? 'lane held'}). A re-join drops them:`);
      console.log(`  ${n.leave}`);
      console.log(`  ${n.join}`);
    }
    // No live node record means the planned caps are configured but
    // advertised nowhere — the same join-time-state gap the per-node
    // refreshes above close for live nodes, closed here by the join itself.
    if (laneReport.joins.length > 0) {
      console.log('planned caps are join-time state — no live node on this machine carries them; join to advertise:');
      for (const cmd of laneReport.joins) console.log(`  ${cmd}`);
    }
    return init?.status === 'error' ? 1 : 0;
  }
  // `contributor` is the planned public compute enrollment surface (a plan,
  // not a registry verb): it answers before the fleet parser and before the
  // dispatcher --help, so `contributor --help` prints its own usage.
  if (args[0] === 'contributor') {
    return (await import('./node-contributor.js')).cmdNodeContributor(args.slice(1));
  }
  const fleetVerb = NODE_FLEET_VERBS.find(verb => verb === args[0]);
  if (args.includes('--help') || args.includes('-h')) {
    // `bridge` owns its --help text (it adds the dry-run note); every other
    // verb gets help scoped to what was asked. Bare and unknown verbs keep
    // the full command list.
    if (args[0] === 'bridge') return (await import('./node-bridge.js')).cmdNodeBridge(args.slice(1));
    const help = await scopedNodeHelp(args[0], args, fleetVerb);
    console.log(help ?? `${USAGE}\nbootstrap is a planning stub: no VM creation, login, or registry calls.\n\n${NODE_FLEET_USAGE}\n\n${NODE_POOL_HEADER}\n${NODE_EXTRA_USAGE}`);
    return 0;
  }
  // `beat --watch` / `renew --watch` are dispatcher-level keep-alives, not
  // fleet flags: each loops the ordinary verb (pool-aware through the same
  // dispatch) until stopped.
  if (fleetVerb === 'beat' && hasNodeWatchFlag(args.slice(1))) {
    return (await import('./node-beat-watch.js')).cmdNodeBeatWatch(args.slice(1));
  }
  if (fleetVerb === 'renew' && hasNodeWatchFlag(args.slice(1))) {
    return (await import('./node-renew-watch.js')).cmdNodeRenewWatch(args.slice(1));
  }
  if (args[0] === 'bridge') return (await import('./node-bridge.js')).cmdNodeBridge(args.slice(1));
  if (fleetVerb) return (await import('./node-fleet.js')).cmdNodeFleet(fleetVerb, args.slice(1), deps);
  const json = args.includes('--json');
  const flags = args.slice(1);
  const bootstrap = args[0] === 'bootstrap';
  const dryRun = flags.includes('--dry-run') &&
    flags.every((flag) => flag === '--dry-run' || flag === '--json') &&
    new Set(flags).size === flags.length;
  if (bootstrap && dryRun) {
    const plan = nodeBootstrapPlan();
    if (json) console.log(JSON.stringify(plan));
    else {
      console.log('Node bootstrap plan (dry-run only; registry integration is a stub).');
      console.log(`Template: ${plan.template}`);
      plan.steps.forEach((step, index) => console.log(`${index + 1}. ${step}`));
    }
    return 0;
  }
  // Only `bootstrap --dry-run` is a valid leftover. Bare `phm node`, stray
  // flags and unknown verbs get the command list, never bootstrap's contract.
  const error = bootstrap ? `Node bootstrap is dry-run only. ${USAGE}`
    : args.length === 0 || args[0]!.startsWith('-') ? 'Usage: phm node <command> [arguments] [--json]. Run: phm node --help for the command list.'
    : `Unknown node command '${args[0]}'.${didYouMeanSubcommand('node', args[0]!)} Run: phm node --help`;
  if (json) console.log(JSON.stringify({ schemaVersion: 1, command: 'node',
    error: { code: 'usage', message: error, fix: 'Run: phm node --help' },
    ...(bootstrap ? { executable: false } : {}) }));
  else console.error(error);
  return 2;
}
