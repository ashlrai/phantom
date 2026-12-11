/** `phm node self-update [--owner <scope>] [--target <x.y.z>] [--json]`: per-node phm version drift. Plan only. */
import type { DriveNodes, NodeView } from '../core/drive/nodes/index.js';
import { localPhmVersion, planNodeSelfUpdate } from '../core/drive/nodes/phm-version.js';
import type { SelfUpdateTopology } from '../core/drive/nodes/phm-version.js';
import { validId } from '../core/drive/nodes/state.js';
import { UsageError, joinHintCommand, knownOwnerScopes } from '../core/drive/nodes/commands.js';

export const SELF_UPDATE_USAGE = 'Usage: phm node self-update [--owner <scope>] [--target <x.y.z>] [--json]\n' +
  'Plan only: reports which nodes run a different phm build than --target (default: this machine). Never updates anything.\n' +
  'With --json every failure prints {"schemaVersion":1,"command":"self-update","readOnly":true,"error":{"code","message","fix"}} on stdout.';

export interface SelfUpdateDeps {
  /** Nodes for an owner scope; defaults to the configured pool, else the local registry. */
  nodes?: (owner: string | null) => Promise<NodeView[]>;
  localVersion?: () => string | null;
  /** Topology the steps describe. Only consulted when `nodes` is injected —
   *  the default path detects pool vs standalone itself. Defaults to 'pool',
   *  the topology the drift steps were written for. */
  topology?: SelfUpdateTopology;
  /** Owner scopes the standalone store knows, consulted only when --owner is
   *  absent and no pool is configured so the refusal can name them. Defaults
   *  to reading the local nodes store. */
  ownerScopes?: () => string[] | null;
}

/** The standalone nodes store this command reads when no pool is configured. */
async function standaloneDrive(): Promise<DriveNodes> {
  const [{ DriveNodes: Nodes, LocalNodesStore }, { ashlrHome }, { canonicalPath, privateDirectory }, { join }] = await Promise.all([
    import('../core/drive/nodes/index.js'), import('../core/cloud/store.js'), import('../core/universe/artifacts.js'), import('node:path')]);
  return new Nodes({ transaction: fn => new LocalNodesStore(privateDirectory(canonicalPath(join(ashlrHome(), 'nodes')))).transaction(fn) });
}

/** The missing --owner fix names the scopes the store already knows — the same
 *  first-run hint status/list/join print — so a node that just joined under
 *  `acme` is not told a bare "Add --owner <scope>" it must go look up. One
 *  known scope gets the runnable command; several list the choices; an empty
 *  store names the join that creates the first. This fix only runs on the
 *  standalone path (a configured pool returns before it), so the join hint
 *  names the keep-alive `--watch` join — a bare join's session dies 30 s
 *  after its last beat. */
function selfUpdateOwnerFix(scopes: string[] | null): string {
  if (scopes === null) return 'Add --owner <scope>, or configure a node pool first. Run: phm node self-update --help';
  if (scopes.length === 0) return 'No owner scope exists in this store yet — join this computer first: phm node join --owner <scope> --watch. Run: phm node self-update --help';
  if (scopes.length === 1) return `Run: phm node self-update --owner ${scopes[0]}`;
  return `Add --owner <scope>; this store knows: ${scopes.join(', ')}. Run: phm node self-update --help`;
}

async function defaultNodes(owner: string | null, deps: SelfUpdateDeps): Promise<{ nodes: NodeView[]; topology: SelfUpdateTopology }> {
  const { readPoolConfig, callPool } = await import('../core/drive/nodes/pool-host.js');
  const pool = (await import('./node-pool.js')).hasNodePool() ? readPoolConfig() : null;
  if (pool) {
    const scope = owner ?? pool.owner;
    return { nodes: (callPool(pool, 'status', ['--owner', scope]).result['nodes'] as NodeView[] | undefined) ?? [], topology: 'pool' };
  }
  if (owner === null) {
    const scopes = deps.ownerScopes !== undefined ? deps.ownerScopes() : knownOwnerScopes(await standaloneDrive());
    throw new UsageError('missing-flag', '--owner is required without a configured node pool', selfUpdateOwnerFix(scopes));
  }
  const drive = await standaloneDrive();
  const nodes = drive.view([owner]).nodes;
  // view() scopes each node's owners to the requested scope, but the drift
  // plan's re-join steps must restore every scope the node advertised — the
  // same rule expiredRejoinHints follows through the raw record, since a
  // scoped read would hand the operator a re-join that silently drops the
  // node's other scopes. One snapshot recovers the full advertised lists;
  // caps and slotsBound are never scope-filtered, so owners is the only
  // field the view narrowed.
  const advertisedOwners = new Map(drive.snapshot().nodes.map(n => [n.nodeId, n.owners ?? []]));
  return { nodes: nodes.map(n => ({ ...n, owners: advertisedOwners.get(n.nodeId) ?? n.owners })), topology: 'standalone' };
}

export async function cmdNodeSelfUpdate(args: string[], deps: SelfUpdateDeps = {}): Promise<number> {
  const json = args.includes('--json');
  // self-update is plan-only — it never updates a node — so every reply,
  // success or failure, is a read report. Its --json envelopes carry the same
  // `readOnly` marker the sibling node-fleet read verbs (status, list, plan,
  // result) stamp, so a consumer tells this report from an actionable reply
  // without keeping a verb table; the name alone suggests mutation.
  const fail = (message: string): number => {
    if (json) console.log(JSON.stringify({ schemaVersion: 1, command: 'self-update', readOnly: true,
      error: { code: 'usage', message, fix: 'Run: phm node self-update --help' } }));
    else console.error(`${message}\n${SELF_UPDATE_USAGE}`);
    return 2;
  };
  const values = new Map<string, string>();
  let jsonSeen = false;
  for (let i = 0; i < args.length; i++) {
    const [name, inline] = args[i]!.split(/=(.*)/s, 2) as [string, string | undefined];
    if (name === '--json' && inline === undefined) {
      // --json is a once-only switch like the valued flags' single value: a
      // doubled spelling is a usage error, not a silently accepted repeat.
      if (jsonSeen) return fail('--json was given more than once.');
      jsonSeen = true; continue;
    }
    if (name !== '--owner' && name !== '--target') return fail(`Unsupported flag for self-update: ${name}. It is plan-only.`);
    const value = inline ?? args[++i];
    if (value === undefined || value.startsWith('--') || values.has(name)) return fail(`${name} needs exactly one value.`);
    values.set(name, value);
  }
  const owner = values.get('--owner') ?? null;
  if (owner !== null && !validId(owner)) return fail('--owner is not a valid scope id.');
  const target = values.get('--target') ?? (deps.localVersion ?? localPhmVersion)();
  if (target !== null && !/^\d{1,9}\.\d{1,9}\.\d{1,9}(?:[-+][0-9A-Za-z.-]*)?$/.test(target)) return fail('--target must look like 3.30.34.');
  try {
    const resolved = deps.nodes
      ? { nodes: await deps.nodes(owner), topology: deps.topology ?? 'pool' }
      : await defaultNodes(owner, deps);
    // The standalone rejoin steps name each drifted node's profile-restoring
    // join — joinHintCommand keeps the owners, caps and the durable slotsBound
    // the node last advertised (and filters the phm-<version> cap join
    // re-derives). The effective `slots` stays out: measured beats write it —
    // a hold reports 0 — and restoring it would pin a transient sample as the
    // operator's bound, the same rule nodeProfile's projection follows. --watch
    // is the standalone keep-alive every other rejoin hint prints; only the
    // standalone branch reads it, so pool plans ignore the callback.
    const plan = planNodeSelfUpdate(resolved.nodes, target, resolved.topology,
      { rejoin: n => joinHintCommand(n.nodeId,
        { owners: n.owners, caps: n.caps, slots: n.slotsBound }, { watch: true }) });
    if (json) console.log(JSON.stringify({ command: 'self-update', readOnly: true, ...plan }));
    else {
      console.log(`target: ${plan.target ?? 'unknown'} (plan only)`);
      // slots is the advertised admission bound, the same field `phm node
      // status` prints: a reported number, or 'unbounded' when none was ever
      // reported — an absent bound is legacy routing, not a measured zero, so
      // it must not read as the '-' placeholder an empty list uses.
      for (const n of plan.nodes) console.log(`node ${n.nodeId} ${n.live ? 'live' : 'expired'} version=${n.version ?? 'unreported'} slots=${n.slots ?? 'unbounded'} ${n.status}`);
      plan.steps.forEach((s, i) => console.log(`${i + 1}. ${s}`));
    }
    return 0;
  } catch (error) {
    // A missing --owner with no configured pool is bad usage (exit 2); a
    // registry or pool read failure is operational (exit 1, fixed message).
    // defaultNodes raises the missing-owner case as a UsageError whose fix
    // already names the scopes the store knows; a bare '--owner' Error keeps
    // the generic fix for any path that still throws one.
    const usageError = error instanceof UsageError || (error instanceof Error && error.message.startsWith('--owner')) ? error : null;
    const message = usageError?.message ?? 'Node registry unavailable. Check the pool config and SSH approvals.';
    const fix = error instanceof UsageError ? error.fix
      : usageError ? 'Add --owner <scope>, or configure a node pool first. Run: phm node self-update --help'
      : 'Check the pool config and SSH approvals.';
    if (json) console.log(JSON.stringify({ schemaVersion: 1, command: 'self-update', readOnly: true,
      error: { code: usageError ? 'usage' : 'error', message, fix } }));
    else if (error instanceof UsageError) console.error(`${message} Fix: ${fix}`);
    else console.error(usageError ? `${message}\n${SELF_UPDATE_USAGE}` : message);
    return usageError ? (error instanceof UsageError ? error.exit : 2) : 1;
  }
}
