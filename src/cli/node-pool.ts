import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir, hostname } from 'node:os';
import { nodeSampleHostId } from '../core/drive/nodes/capacity-sample.js';
import { validCap, validId } from '../core/drive/nodes/state.js';
import { readNodeCapacity } from '../core/drive/nodes/capacity.js';
import { ashlrHome } from '../core/cloud/store.js';
import { callPool, configurePool, poolDirectory, readPoolConfig, serveNodeRpc, type NodeRpcRequest, type PoolConfig } from '../core/drive/nodes/pool-host.js';
import { callNodeSsh, sshApprovalStep, validSshHost } from '../core/drive/nodes/ssh.js';
import { probeNodeLanes, runNodeWorker } from '../core/drive/nodes/worker.js';
import { nextWorkerBackoff, pendingWorkerBackoffMs, recordWorkerCycle, waitWorkerBackoff, workerCycleProductive, type WorkerBackoffStep } from '../core/drive/nodes/worker-backoff.js';
import { installedAgentClis } from '../core/drive/nodes/provider-binary.js';
import { poolJoinCapsHint, poolJoinCapsNote, poolJoinReadinessNote } from '../core/drive/nodes/pool-readiness.js';
import { rememberPoolNode } from '../core/pools/nodes.js';

export function hasNodePool(): boolean { return existsSync(join(ashlrHome(), 'node-pool', 'config.json')); }

/** Local argument and identity refusals: fixed operator-facing strings, safe to show verbatim. */
class PoolUsageError extends Error {}

/** Missing pool config is an operational state, not bad usage: name it truthfully. */
class PoolNotConfigured extends Error {}

/** True when this Mac's standalone registry already holds node records. */
function standaloneNodesPresent(): boolean {
  try {
    const state = JSON.parse(readFileSync(join(ashlrHome(), 'nodes', 'nodes.json'), 'utf8')) as { nodes?: unknown } | null;
    const nodes = state?.nodes;
    return Array.isArray(nodes) && nodes.length > 0;
  } catch { return false; }
}

/** The no-config refusal names the real state instead of the generic pool mask. */
function poolConfigMissing(): string {
  return standaloneNodesPresent()
    ? 'This Mac uses the standalone node registry, which has no pool witness; this command runs only inside a configured multi-Mac pool.'
    : 'This Mac has no node pool configuration; this command runs only inside a configured multi-Mac pool.';
}

function flags(args: string[], values: string[], booleans: string[] = []): Map<string, string> {
  const out = new Map<string, string>();
  for (let i = 0; i < args.length; i++) {
    // --flag=value spells the same flag as --flag value — the form the
    // standalone fleet parser and the explicit-join pre-check already take,
    // so first enrollment accepts it too instead of refusing the spelling.
    const arg = args[i]!;
    const eq = arg.indexOf('=');
    const key = eq === -1 ? arg : arg.slice(0, eq);
    const inline = eq === -1 ? undefined : arg.slice(eq + 1);
    if (out.has(key)) throw new PoolUsageError('Duplicate node pool flag');
    if ((key === '--json' || booleans.includes(key)) && inline === undefined) out.set(key, '');
    else if (values.includes(key)) {
      const value = inline ?? args[i + 1];
      if (value === undefined || (inline === undefined && value.startsWith('--'))) {
        throw new PoolUsageError('Invalid node pool flags; run phm node --help');
      }
      if (inline === undefined) i++;
      out.set(key, value);
    } else throw new PoolUsageError('Invalid node pool flags; run phm node --help');
  }
  return out;
}
function configFrom(f: Map<string, string>, role: PoolConfig['role']): PoolConfig {
  return { role, node: f.get('--node') ?? '', owner: f.get('--owner') ?? '', primary: f.get('--primary') ?? '', backup: f.get('--backup') ?? '' };
}
/** True when the pool already holds a live session under this node id. `status`
 * is a read verb, so it answers even while the witness is demoted; any transport
 * failure reads as "not live" and the join attempt then reports the real
 * unreachable error itself. */
function poolNodeLive(config: PoolConfig): boolean {
  try {
    const view = callPool(config, 'status', []).result as { nodes?: unknown };
    return Array.isArray(view.nodes) && view.nodes.some(entry =>
      typeof entry === 'object' && entry !== null &&
      (entry as { nodeId?: unknown }).nodeId === config.node &&
      (entry as { live?: unknown }).live === true);
  } catch { return false; }
}
async function readRequest(): Promise<NodeRpcRequest | { kind: 'replica'; report?: unknown } | { kind: 'node-health'; sample?: unknown } |
  import('../core/pools/session-service.js').PoolSessionsRpc> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    bytes += Buffer.byteLength(chunk);
    if (bytes > 128 * 1024) throw new Error('Node RPC request too large');
    chunks.push(Buffer.from(chunk));
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

export async function cmdNodePool(verb: string, args: string[], deps: { installedClis?: () => string[]; hostname?: () => string; capacity?: typeof readNodeCapacity } = {}): Promise<number> {
  const json = args.includes('--json');
  const emit = (value: unknown) => console.log(json ? JSON.stringify(value) : JSON.stringify(value, null, 2));
  try {
    // Join has two forms that must not mix: enrollment flags --primary/
    // --backup (probe this machine's lanes and capacity, first join only)
    // and explicit router-client flags --caps/--slots (an existing pool
    // member re-pinning its registration). --caps/--slots flip the call to
    // the explicit path below, where leftover --primary/--backup would cross
    // SSH as a masked pool refusal — or, with no pool config yet, read as
    // "no node pool configuration". Refuse the mix by name before either.
    if (verb === 'join') {
      const has = (name: string) => args.some(a => a === name || a.startsWith(`${name}=`));
      if ((has('--primary') || has('--backup')) && (has('--caps') || has('--slots'))) {
        throw new PoolUsageError('Pool join cannot combine --primary/--backup enrollment flags with --caps/--slots explicit flags. Enrollment probes this machine\'s lanes and capacity itself: drop --caps/--slots to enroll, or drop --primary/--backup for an explicit join.');
      }
    }
    if (verb === 'pool' || (verb === 'join' && !args.some(a => /^--(?:caps|slots)(?:=|$)/.test(a)))) {
      const f = flags(args, [...(verb === 'pool' ? ['--role'] : []), '--node', '--owner', '--primary', '--backup']);
      const role = verb === 'join' ? 'worker' : f.get('--role') as PoolConfig['role'];
      const existing = verb === 'join' ? readPoolConfig() : null;
      const config = existing ?? configFrom(f, role);
      // Same hostname fold `phm node join` and `phm node capacity` use, so a
      // pool join advertises the id those documents name (`.local` included).
      if (!existing && verb === 'join' && !f.has('--node')) config.node = nodeSampleHostId(deps.hostname ?? hostname);
      // Each identity refusal names its flag: a first enrollment that forgets
      // --owner, --node or a pool alias, reuses one SSH alias for both pool
      // hosts, or repeats a join with a changed flag must not dead-end on one
      // generic message.
      const changed = existing && ['--role', '--node', '--owner', '--primary', '--backup']
        .find(key => f.has(key) && f.get(key) !== existing[key.slice(2) as keyof PoolConfig]);
      if (changed) throw new PoolUsageError(`Join cannot change pool identity; ${changed} differs from this computer's saved pool config.`);
      // An absent alias flag and a malformed one are different mistakes: the
      // first says "Add --backup <alias>", the second names the bad flag —
      // the same split --owner and --node already make.
      const missingAlias = (['primary', 'backup'] as const).filter(key => config[key] === '');
      if (missingAlias.length === 2) throw new PoolUsageError('Add --primary <alias> and --backup <alias>: the team SSH config aliases of the pool\'s two hosts.');
      if (missingAlias.length === 1) {
        const key = missingAlias[0]!;
        throw new PoolUsageError(`Add --${key} <alias>: the team SSH config alias of the pool's ${key} host.`);
      }
      if (!validSshHost(config.primary)) throw new PoolUsageError('--primary is not a valid SSH config alias.');
      if (!validSshHost(config.backup)) throw new PoolUsageError('--backup is not a valid SSH config alias.');
      if (config.primary === config.backup) throw new PoolUsageError('--primary and --backup must name two different SSH aliases.');
      if (!validId(config.owner)) throw new PoolUsageError(config.owner === ''
        ? 'Add --owner <scope>: the label this pool\'s jobs carry.'
        : '--owner is not a valid scope id.');
      if (!validId(config.node)) throw new PoolUsageError(verb === 'join' && !f.has('--node')
        ? 'This computer\'s hostname cannot form a node id; pass --node <id> explicitly.'
        : verb === 'pool' && !f.has('--node') ? 'Add --node <id>: the name this computer joins the pool under.'
        : '--node is not a valid node id.');
      if (verb === 'pool' && config.role !== 'primary' && config.role !== 'backup') throw new PoolUsageError('phm node pool --role must be primary or backup');
      if (verb === 'join') {
        const capacity = readNodeCapacity();
        const lanes = probeNodeLanes();
        // The same file-presence probe the standalone join pays: community
        // agent CLIs (aider, gemini, ...) are --caps candidates an explicit
        // join can advertise even when no codex/claude sign-in or local model
        // lane was detected — installed is never signed in.
        const installed = (deps.installedClis ?? installedAgentClis)();
        // A live session already held under this node id — a running worker or
        // an unexpired join — makes the pool refuse the join, and that refusal
        // is indistinguishable from a transport failure over SSH. Ask the
        // pool's own status read first so the common repeat-join case names
        // its real fix instead of the generic approval steps.
        if (poolNodeLive(config)) {
          emit({ schemaVersion: 1, command: verb, registered: false,
            error: { code: 'node-live',
              message: `Node '${config.node}' already holds a live session in this pool — a running worker batch or an unexpired join.`,
              fix: 'Stop the worker or wait for the session to expire (about 30 seconds after its last heartbeat), then retry: phm node join --json. Check live sessions with: phm node status --json' } });
          return 1;
        }
        let result: ReturnType<typeof callPool>;
        try {
          result = callPool(config, 'join', ['--node', config.node, '--caps', lanes.join(','), '--slots', String(capacity.slots)]);
        } catch {
          emit({ schemaVersion: 1, command: verb, registered: false,
            error: { code: 'unreachable',
              message: 'Pool join did not complete: the primary or backup did not accept the request. Usual causes are SSH trust not yet approved on this computer, `phm` missing on a pool Mac\'s SSH PATH, or the backup witness being unreachable.',
              fix: 'Run the printed approval steps, then retry: phm node join --json' },
            approvalSteps: [sshApprovalStep(config.primary), sshApprovalStep(config.backup)] });
          return 1;
        }
        if (result.demoted || !result.result['session']) {
          // A demoted reply is a custody-layer hold, not a join refusal: the
          // request reached the witness layer under a custody origin that is
          // not the pool's current authority (result.active), so it was fenced
          // before join logic ran — the active witness is usually unreachable
          // over SSH while the standby still counts it live, or custody is
          // mid-handoff. That is a different cause and remedy than the active
          // witness running join and returning no session (a live session
          // appearing mid-join), so the two name different fixes instead of one
          // "live session / witness moved" guess that sends the operator to
          // the wrong check. result.active is the role name the reply already
          // carries — never a host, address or credential.
          const error = result.demoted
            ? { code: 'held',
                message: `The pool's active witness is '${result.active}', and this join was held because the request's custody did not match it — it was not admitted by the pool's current authority.`,
                fix: `Check that the ${result.active} witness is reachable over SSH and its watch heartbeat is live (phm node watch --json on that host), or wait for custody to pass to the standby after about 15 minutes of its silence, then retry: phm node join --json` }
            : { code: 'held',
                message: 'The pool answered but did not accept this node\'s registration — a live session may have appeared mid-join, or the witness moved.',
                fix: 'Check live sessions with: phm node status --json, then retry: phm node join --json' };
          emit({ schemaVersion: 1, command: verb, registered: false, error });
          return 1;
        }
        // Registration proves the route, then release the probe session so the
        // worker can establish its own. A failed release only leaves the probe
        // session to expire on its own — enrollment itself already succeeded.
        let released = true;
        try {
          callPool(config, 'leave', ['--node', config.node, '--session', String(result.result['session'])]);
        } catch { released = false; }
        if (!existing) {
          try { configurePool(config); } catch {
            emit({ schemaVersion: 1, command: verb, registered: true, configured: false,
              error: { code: 'error',
                message: 'The node registered with the pool, but this computer\'s pool configuration could not be written.',
                fix: 'Check that the Phantom state directory is a private directory you own, then retry: phm node join --json' } });
            return 1;
          }
        }
        const healthRefresh = (await import('./node-health.js')).registerEnrolledNodeHealth();
        // A registered join that is not ready names why in the same note slot
        // the probe-release warning uses, so first-run operators are not left
        // reading bare `ready: false` with empty lanes or a held capacity.
        const readiness = poolJoinReadinessNote(lanes, capacity, { installedClis: installed, nodeId: config.node });
        // The capsHint/capsNote pair is the standalone join's installedClis
        // story on the pool path: a join that advertised lanes still leaves
        // installed community CLIs unadvertised, and the explicit re-join
        // that keeps the probed lanes while adding them is the only way to
        // claim them — --caps replaces the whole advertisement pool-side.
        const capsHint = poolJoinCapsHint(lanes, installed);
        const capsNote = poolJoinCapsNote(lanes, installed, { nodeId: config.node, slots: capacity.slots });
        const notes = [
          ...(released ? [] : ['the probe session was not released; it expires within about 30 seconds — a worker started now may report node-already-live once']),
          ...(readiness === undefined ? [] : [readiness]),
          ...(capsNote === undefined ? [] : [capsNote]),
          // First enrollment is the moment the runner question exists: `next`
          // prints a placeholder path, so name where the reviewed wrapper
          // comes from instead of leaving the command unrunnable.
          ...(!existing ? ['The worker needs a reviewed host-owned runner — build the wrapper per docs/NODES.md (Reference runner), then pass its absolute path to --runner.'] : []),
        ];
        if (!rememberPoolNode(homedir(), config.node)) notes.push('Refresh the pool inventory with phm pools discover.');
        emit({ schemaVersion: 1, command: verb, registered: true, role: config.role, lanes, capacity,
          ...(healthRefresh ? { healthRefresh } : {}),
          ready: !capacity.held && lanes.length > 0,
          // Same field name and meaning as the standalone join's reply:
          // installed agent CLIs --caps can advertise, never advertised lanes.
          ...(installed.length ? { installedClis: installed } : {}),
          // Same field name as the standalone join's capsHint — here the
          // value is the full probed lane set plus the installed CLIs,
          // because the pool-side join takes --caps verbatim and re-derives
          // no local-model or version caps the way the standalone join does.
          ...(capsHint === null ? {} : { capsHint }),
          ...(notes.length ? { note: notes.join(' ') } : {}),
          next: 'phm node worker --runner /absolute/host-owned-runner --json', ...result.result });
        return 0;
      }
      configurePool(config);
      const healthRefresh = (await import('./node-health.js')).registerEnrolledNodeHealth();
      // `pool --role` accepts only primary|backup — the two witness hosts —
      // and writes this Mac's pool identity without enrolling it as a work
      // node. The documented next step on both hosts is the foreground watch
      // heartbeat (docs/AGENT-NETWORK.md); without it the pool has a config
      // but no witness, so `next` names the command the way the join reply
      // names its runner. `command` keeps the envelope every sibling emit
      // carries.
      emit({ schemaVersion: 1, command: verb, configured: true, role,
        ...(healthRefresh ? { healthRefresh } : {}),
        approvalSteps: [sshApprovalStep(config.primary), sshApprovalStep(config.backup)],
        next: 'phm node watch --json' });
      return 0;
    }
    if (verb === 'replica') {
      const action = args[0];
      if (action !== 'status' && action !== 'sync') throw new PoolUsageError('Use phm node replica status|sync');
      const f = flags(args.slice(1), action === 'sync' ? ['--leader'] : []);
      const { fleetReplicaStatus, syncFleetReplica } = await import('../core/fleet/fleet-replica.js');
      const leader = f.get('--leader');
      if (leader !== undefined && !validSshHost(leader)) throw new PoolUsageError('Use an explicit SSH config alias for --leader');
      const result = action === 'sync' ? await syncFleetReplica({ leader, force: true }) : fleetReplicaStatus();
      // A sync with no configured leader returns before any SSH attempt, so
      // every status field stays null and cannot explain the exit-1 failure:
      // name the missing precondition and its fixes in-band instead.
      const unsourced = action === 'sync' && result.leader === null;
      emit({ schema: 'fleet.replica.status.v1', ...result,
        ...(unsourced ? { error: { code: 'no-leader',
          message: 'No fleet leader is configured on this computer, so replica sync has no snapshot source.',
          fix: 'Pass --leader <ssh-alias> to name the fleet leader (saved for later syncs), or join a node pool whose primary supplies one; then retry: phm node replica sync --json' } } : {}) });
      return action === 'sync' && (!result.leader || result.lastError || result.source?.stale) ? 1 : 0;
    }
    if (verb === 'rpc') {
      flags(args, []);
      const request = await readRequest();
      if (request?.kind === 'replica') {
        const { serveFleetReplica } = await import('../core/fleet/fleet-replica.js');
        emit(await serveFleetReplica(request));
        return 0;
      }
      if (request?.kind === 'pool-sessions') {
        const { servePoolSessions } = await import('../core/pools/session-service.js');
        emit(await servePoolSessions(request, { home: homedir() }));
        return 0;
      }
      const config = readPoolConfig();
      if (!config) throw new PoolNotConfigured(poolConfigMissing());
      if (request?.kind === 'node-health') {
        if (config.role !== 'primary') throw new PoolUsageError('Node health reports are received by the pool primary.');
        const { parseNodeHealthSample, saveNodeHealthSample } = await import('../core/fleet/node-health-inventory.js');
        const sample = parseNodeHealthSample(request.sample);
        emit({ accepted: sample !== null && sample.node !== config.node && saveNodeHealthSample(sample, 'ssh') });
        return 0;
      }
      emit(serveNodeRpc(config, request));
      return 0;
    }
    const config = readPoolConfig();
    if (!config) throw new PoolNotConfigured(poolConfigMissing());
    if (verb === 'watch') {
      const f = flags(args, [], ['--once']);
      if (config.role === 'worker') throw new PoolUsageError('Only primary and backup watch the runner heartbeat');
      do {
        const envelope: NodeRpcRequest = { kind: config.role === 'primary' ? 'witness' : 'client',
          request: { origin: config.role, action: 'heartbeat' } };
        const result = config.role === 'primary' ? callNodeSsh(config.backup, envelope) : serveNodeRpc(config, envelope);
        // Witness snapshots contain private run state and are never printed.
        const reported = config.role === 'primary' ? (result as { reply: unknown }).reply : result;
        emit(reported);
        if (f.has('--once')) break;
        await new Promise(resolve => setTimeout(resolve, 5000));
      } while (!f.has('--once'));
      return 0;
    }
    if (verb === 'worker') {
      const f = flags(args, ['--runner'], ['--light']);
      const runner = f.get('--runner');
      if (!runner) throw new PoolUsageError('Worker requires --runner /absolute/host-owned-runner — a reviewed, host-owned wrapper; build it per docs/NODES.md (Reference runner).');
      // Unproductive cycles (pool unreachable, join refused, empty queue, host
      // held) make the next cycle wait before it joins, so a host restart loop
      // cannot spin. A worker started from a terminal reports the streak but
      // never sleeps.
      const backoffDir = (() => { try { return poolDirectory(); } catch { return null; } })();
      if (backoffDir !== null && !process.stdout.isTTY) await waitWorkerBackoff(pendingWorkerBackoffMs(backoffDir));
      const record = (productive: boolean): WorkerBackoffStep =>
        backoffDir === null ? nextWorkerBackoff(0, productive) : recordWorkerCycle(backoffDir, productive);
      let result: Record<string, unknown>;
      try { result = await runNodeWorker(config, runner, f.has('--light')); }
      catch (error) { record(false); throw error; }
      const step = record(workerCycleProductive(result));
      emit({ schemaVersion: 1, ...result, ...(step.delayMs ? { backoffMs: step.delayMs, idleCycles: step.idleCycles } : {}) });
      return 0;
    }
    // An explicit join (--caps/--slots bypassed enrollment above) is the
    // router-client form: the pool-side parser still requires --node, pins
    // --owner to this pool's configured scope and bounds --caps/--slots, but
    // every one of those refusals crosses SSH masked as a witness demotion
    // ('held: inactive-runner'). Check the same contract here so the operator
    // gets the flag named at exit 2 before any dial — the rule the
    // enrollment branch's identity refusals already follow. Only the join
    // flags are read; every other parser refusal stays pool-masked like it is
    // for every verb on this path.
    if (verb === 'join') {
      const take = (name: string): string | undefined => {
        for (let i = 0; i < args.length; i++) {
          const a = args[i]!;
          if (a === name) return args[i + 1];
          if (a.startsWith(`${name}=`)) return a.slice(name.length + 1);
        }
        return undefined;
      };
      for (const name of ['--node', '--owner', '--caps', '--slots']) {
        if (args.filter(a => a === name || a.startsWith(`${name}=`)).length > 1) {
          throw new PoolUsageError(`${name} was given more than once.`);
        }
      }
      // A valued flag spelled with no value — `--caps` last on the line or
      // `--caps --json` — reads through `take` exactly like an absent flag
      // (undefined, or the next flag's own spelling), so it would cross SSH
      // and come back masked as a pool failure where the pool parser's
      // missing-value refusal is a usage error this pre-check names at exit
      // 2. `--flag=` and `--flag ""` still carry a value — an empty caps
      // list is a legitimate lane-less join pool-side — so only the space
      // form with no usable next argument is refused here. --node needs no
      // entry: its absent-or-valueless read already lands on the dedicated
      // 'needs --node <id>' refusal below.
      const missingValue = (name: string): boolean => {
        for (let i = 0; i < args.length; i++) {
          const a = args[i]!;
          if (a === name) return args[i + 1] === undefined || args[i + 1]!.startsWith('--');
          if (a.startsWith(`${name}=`)) return false;
        }
        return false;
      };
      for (const name of ['--owner', '--caps', '--slots']) {
        if (missingValue(name)) throw new PoolUsageError(`${name} needs a value.`);
      }
      const nodeId = take('--node');
      if (nodeId === undefined || nodeId.startsWith('--')) {
        throw new PoolUsageError('Explicit pool join needs --node <id>: it names the node this join enrolls under. Bare `phm node join --json` re-enrolls this computer with its probed lanes instead.');
      }
      if (!validId(nodeId)) throw new PoolUsageError('--node is not a valid node id.');
      const owner = take('--owner');
      if (owner !== undefined && !owner.startsWith('--') && owner !== config.owner) {
        throw new PoolUsageError(`--owner must be this pool's configured scope '${config.owner}'.`);
      }
      const caps = take('--caps');
      if (caps !== undefined && !caps.startsWith('--')) {
        const parts = caps.split(',').map(c => c.trim());
        const items = parts.filter(Boolean);
        // A real entry beside an empty one is a stray comma that would
        // silently narrow the advertisement — name it before the dial, the
        // same refusal the standalone list parser makes.
        if (items.length > 0 && items.length !== parts.length) {
          throw new PoolUsageError('--caps has an empty entry — a stray, leading, trailing or doubled comma leaves nothing between separators.');
        }
        if (items.length > 64 || !items.every(validCap)) {
          throw new PoolUsageError('--caps must be a comma-separated list of up to 64 capabilities.');
        }
      }
      const slots = take('--slots');
      if (slots !== undefined && !slots.startsWith('--') && (!/^\d{1,15}$/.test(slots) || Number(slots) > 64)) {
        throw new PoolUsageError('--slots must be an integer from 0 to 64.');
      }
    }
    if (verb === 'join') {
      const capacity = (deps.capacity ?? readNodeCapacity)();
      if (capacity.held) {
        emit({ schemaVersion: 1, command: verb, registered: false, ready: false, capacity,
          error: { code: 'held', message: `Node admission held (${capacity.held}).`, fix: 'Retry after host pressure clears.' } });
        return 1;
      }
    }
    const result = callPool(config, verb, args);
    const joinedNode = result.result['nodeId'];
    if (verb === 'join' && !result.demoted && result.result['session'] && typeof joinedNode === 'string') {
      rememberPoolNode(homedir(), joinedNode);
    }
    emit({ schemaVersion: 1, command: verb, active: result.active, epoch: result.epoch, demoted: result.demoted, ...result.result,
      ...(verb === 'status' ? { capacity: readNodeCapacity() } : {}) });
    return result.demoted ? 1 : 0;
  } catch (error) {
    // Usage refusals name the actual problem; anything else (SSH, witness,
    // store, runner) stays masked behind the fixed pool message.
    if (error instanceof PoolUsageError) {
      emit({ schemaVersion: 1, command: verb, error: { code: 'usage', message: error.message, fix: 'Run: phm node --help' } });
      return 2;
    }
    if (error instanceof PoolNotConfigured) {
      emit({ schemaVersion: 1, command: verb, error: { code: 'error', message: error.message,
        fix: 'Configure this Mac with phm node join --owner <scope> --primary <alias> --backup <alias>, or use the standalone verbs (phm node --help).' } });
      return 1;
    }
    emit({ schemaVersion: 1, command: verb, error: { code: 'error',
      message: 'Node pool operation refused or unavailable. First join requires --owner <scope> --primary <alias> --backup <alias>. On configured Macs use phm node join --json. Check local sign-in and SSH approvals; primary admission requires the backup witness.',
      fix: 'Run: phm node --help' } });
    return 1;
  }
}
