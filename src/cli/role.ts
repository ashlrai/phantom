/**
 * phm role — capability-slot leases (leader, planner, reviewer).
 *
 *   phm role status [--json]
 *   phm role decide <role> --agent <id> --seat <seatId> [--context-tokens <n>] [--exclude <seatId>]... [--json]
 *   phm role claim <role> --agent <id> --seat <seatId> [--ttl-ms <n>] [--json]
 *   phm role heartbeat <role> --agent <id> --epoch <n> [--json]
 *   phm role release <role> --agent <id> --epoch <n> [--json]
 *
 * Roles are capability slots, not model bindings (docs/LEADER.md): decide
 * resolves the slot through the shared seat router over the live capacity
 * snapshot and answers the pure decideLeadership action; claim persists a
 * claimLease/heartbeatLease transition under the store lock — and only
 * when the decision layer says claim or renew. heartbeat and release are
 * the holder's own epoch-fenced transitions. The lease coordinates who
 * acts as the slot on this install; it authenticates nobody — --agent
 * defaults to $PHM_AGENT_ID/$ASHLR_AGENT_ID and is otherwise self-asserted.
 */
import type { RoleLease } from '../core/routing/role-lease.js';
import type { RoleSlot } from '../core/routing/role-slots.js';
import { unknownSubcommandMessage } from './errors.js';

export const ROLE_USAGE =
  'Usage: phm role <status|decide|claim|heartbeat|release> [args] [--json]\n' +
  '  status                                  every slot\'s lease state (vacant/live/expired, holder, epoch)\n' +
  '  decide <leader|planner|reviewer>        resolve the slot and print the leadership action\n' +
  '      --agent <id> --seat <seatId>        caller identity (default $PHM_AGENT_ID/$ASHLR_AGENT_ID)\n' +
  '      [--context-tokens <n>] [--exclude <seatId>]...\n' +
  '  claim <role>                            persist claim/renew when decide allows it\n' +
  '      --agent <id> --seat <seatId> [--ttl-ms <n>]\n' +
  '  heartbeat <role> --agent <id> --epoch <n>\n' +
  '  release <role> --agent <id> --epoch <n>';

const ROLES = new Set<RoleSlot>(['leader', 'planner', 'reviewer']);
const VALUE_FLAGS = new Set(['--agent', '--seat', '--epoch', '--ttl-ms', '--context-tokens']);

interface Parsed {
  positional: string[];
  values: Map<string, string>;
  excludes: string[];
  json: boolean;
  help: boolean;
}

function parseArgs(args: string[]): Parsed | null {
  const out: Parsed = { positional: [], values: new Map(), excludes: [], json: false, help: false };
  const seen = new Set<string>();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--help' || arg === '-h') { out.help = true; return out; }
    if (arg === '--json') {
      if (out.json) return null;
      out.json = true;
      continue;
    }
    if (arg === '--exclude') {
      const value = args[++i];
      if (!value || value.startsWith('--')) return null;
      out.excludes.push(value);
      continue;
    }
    if (VALUE_FLAGS.has(arg)) {
      if (seen.has(arg)) return null;
      seen.add(arg);
      const value = args[++i];
      if (!value || value.startsWith('--')) return null;
      out.values.set(arg, value);
      continue;
    }
    if (arg.startsWith('--')) return null;
    out.positional.push(arg);
  }
  return out;
}

function parseRole(value: string | undefined): RoleSlot | null {
  return value !== undefined && ROLES.has(value as RoleSlot) ? (value as RoleSlot) : null;
}

function parsePositiveInt(value: string | undefined): number | null {
  if (value === undefined || !/^\d+$/.test(value)) return null;
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

function agentIdentity(values: Map<string, string>): string | null {
  const agent = values.get('--agent') ?? process.env['PHM_AGENT_ID'] ?? process.env['ASHLR_AGENT_ID'];
  return agent !== undefined && agent.trim() !== '' ? agent.trim() : null;
}

const isoOrNull = (ms: number | null): string | null => (ms === null ? null : new Date(ms).toISOString());

function leaseJson(lease: RoleLease | null) {
  if (!lease) return null;
  return {
    role: lease.role,
    epoch: lease.epoch,
    holder: lease.holder,
    acquiredAt: isoOrNull(lease.acquiredAtMs),
    heartbeatAt: isoOrNull(lease.heartbeatAtMs),
    ttlMs: lease.ttlMs,
  };
}

function emit(json: boolean, payload: Record<string, unknown>, text: string): void {
  if (json) console.log(JSON.stringify(payload));
  else console.log(text);
}

function usageError(reason?: string): number {
  console.error(`error: ${reason ?? 'invalid role arguments'}\n${ROLE_USAGE}`);
  return 2;
}

async function cmdRoleStatus(parsed: Parsed): Promise<number> {
  const store = await import('../core/routing/role-lease-store.js');
  const nowMs = Date.now();
  const slots = store.roleLeaseStates(nowMs);
  emit(parsed.json,
    // A released lease keeps its epoch record with holder null; it expires
    // nothing, so only a held lease (live or lapsed) reports an expiry.
    { v: 1, command: 'role.status', at: new Date(nowMs).toISOString(), slots: slots.map((s) => ({ ...s, expiresAt: isoOrNull(s.lease?.holder ? s.lease.heartbeatAtMs + s.lease.ttlMs : null) })) },
    slots.map((s) => {
      const holder = s.lease?.holder ? `${s.lease.holder.agentId}@${s.lease.holder.seatId}` : 'unclaimed';
      const expiry = s.expiresInMs !== null ? `, expires in ${Math.max(0, Math.round(s.expiresInMs / 1000))}s` : '';
      return `${s.role.padEnd(8)} ${s.state.padEnd(7)} epoch ${s.lease?.epoch ?? '-'}  ${holder}${expiry}`;
    }).join('\n'));
  return 0;
}

async function cmdRoleDecide(parsed: Parsed): Promise<number> {
  const role = parseRole(parsed.positional[0]);
  const agentId = agentIdentity(parsed.values);
  const seatId = parsed.values.get('--seat');
  const contextTokens = parsed.values.has('--context-tokens') ? parsePositiveInt(parsed.values.get('--context-tokens')) : undefined;
  if (!role || parsed.positional.length !== 1 || !agentId || !seatId || contextTokens === null) return usageError();
  const store = await import('../core/routing/role-lease-store.js');
  const { decideLeadership } = await import('../core/routing/role-lease.js');
  const nowMs = Date.now();
  const live = store.resolveLiveRole(role, { nowMs, ...(contextTokens !== undefined ? { contextTokens } : {}), exclude: parsed.excludes });
  const leases = store.readRoleLeases();
  const lease = leases[role] ?? null;
  const action = decideLeadership(lease, { agentId, seatId }, live.resolution, nowMs);
  const payload = {
    v: 1, command: 'role.decide', at: new Date(nowMs).toISOString(),
    role, agentId, seatId, action,
    lease: leaseJson(lease),
    leaseState: store.roleLeaseStates(nowMs).find((s) => s.role === role)?.state ?? 'vacant',
    resolution: {
      lane: live.resolution.lane ? { seatId: live.resolution.lane.seatId, engine: live.resolution.lane.engine, label: live.resolution.lane.label, hinted: live.resolution.lane.hinted } : null,
      candidates: live.resolution.candidates.map((c) => c.seatId),
      hintHonored: live.resolution.hintHonored,
      why: live.resolution.why,
    },
    snapshotPublishedAt: live.snapshotPublishedAt,
    seats: live.seats,
  };
  emit(parsed.json, payload,
    `${role}: ${action.kind}${action.kind === 'follow' ? ` (held by ${action.holder.agentId}@${action.holder.seatId})` : ''}${action.kind === 'yield' || action.kind === 'stand-by' ? ` — ${action.reason}` : ''}\n${live.resolution.why}`);
  return 0;
}

async function cmdRoleClaim(parsed: Parsed): Promise<number> {
  const role = parseRole(parsed.positional[0]);
  const agentId = agentIdentity(parsed.values);
  const seatId = parsed.values.get('--seat');
  const ttlMs = parsed.values.has('--ttl-ms') ? parsePositiveInt(parsed.values.get('--ttl-ms')) : undefined;
  const contextTokens = parsed.values.has('--context-tokens') ? parsePositiveInt(parsed.values.get('--context-tokens')) : undefined;
  if (!role || parsed.positional.length !== 1 || !agentId || !seatId || ttlMs === null || contextTokens === null) return usageError();
  const store = await import('../core/routing/role-lease-store.js');
  const { decideLeadership } = await import('../core/routing/role-lease.js');
  const nowMs = Date.now();
  const live = store.resolveLiveRole(role, { nowMs, ...(contextTokens !== undefined ? { contextTokens } : {}), exclude: parsed.excludes });
  const lease = store.readRoleLeases()[role] ?? null;
  const action = decideLeadership(lease, { agentId, seatId }, live.resolution, nowMs);
  if (action.kind !== 'claim' && action.kind !== 'renew') {
    emit(parsed.json,
      { v: 1, command: 'role.claim', ok: false, role, agentId, seatId, action, reason: action.kind },
      `role claim refused: ${action.kind}${action.kind === 'follow' ? ` — held by ${action.holder.agentId}@${action.holder.seatId}` : ` — ${action.reason}`}`);
    return 1;
  }
  const result = store.claimRoleLeaseSlot({ role, agentId, seatId, nowMs, ...(ttlMs !== undefined ? { ttlMs } : {}) });
  if (!result.ok && result.reason === 'lock-unavailable') {
    emit(parsed.json, { v: 1, command: 'role.claim', ok: false, role, agentId, seatId, reason: 'lock-unavailable' },
      'role claim failed: the lease store lock stayed contended; retry shortly');
    return 1;
  }
  if (!result.ok) {
    emit(parsed.json,
      { v: 1, command: 'role.claim', ok: false, role, agentId, seatId, reason: 'held', holder: result.holder, expiresAtMs: result.expiresAtMs },
      `role claim refused: held by ${result.holder.agentId}@${result.holder.seatId} until ${new Date(result.expiresAtMs).toISOString()}`);
    return 1;
  }
  emit(parsed.json,
    { v: 1, command: 'role.claim', ok: true, role, agentId, seatId, action: action.kind, takeover: result.takeover, lease: leaseJson(result.lease) },
    `role claim ${action.kind === 'renew' ? 'renewed' : result.takeover ? 'taken over' : 'acquired'}: ${role} epoch ${result.lease.epoch} held by ${agentId}@${seatId} until ${new Date(result.lease.heartbeatAtMs + result.lease.ttlMs).toISOString()}`);
  return 0;
}

async function cmdRoleHeartbeat(parsed: Parsed): Promise<number> {
  const role = parseRole(parsed.positional[0]);
  const agentId = agentIdentity(parsed.values);
  const epoch = parsePositiveInt(parsed.values.get('--epoch'));
  if (!role || parsed.positional.length !== 1 || !agentId || epoch === null) return usageError();
  const store = await import('../core/routing/role-lease-store.js');
  const result = store.heartbeatRoleLeaseSlot({ role, agentId, epoch, nowMs: Date.now() });
  if (!result.ok && result.reason === 'lock-unavailable') {
    emit(parsed.json, { v: 1, command: 'role.heartbeat', ok: false, role, agentId, epoch, reason: 'lock-unavailable' },
      'role heartbeat failed: the lease store lock stayed contended; retry shortly');
    return 1;
  }
  if (!result.ok) {
    emit(parsed.json, { v: 1, command: 'role.heartbeat', ok: false, role, agentId, epoch, reason: 'lost' },
      'role heartbeat lost: the lease was taken over or released; run phm role decide and stand by or re-claim');
    return 1;
  }
  emit(parsed.json, { v: 1, command: 'role.heartbeat', ok: true, role, agentId, epoch, lease: leaseJson(result.lease) },
    `role heartbeat renewed: ${role} epoch ${epoch}`);
  return 0;
}

async function cmdRoleRelease(parsed: Parsed): Promise<number> {
  const role = parseRole(parsed.positional[0]);
  const agentId = agentIdentity(parsed.values);
  const epoch = parsePositiveInt(parsed.values.get('--epoch'));
  if (!role || parsed.positional.length !== 1 || !agentId || epoch === null) return usageError();
  const store = await import('../core/routing/role-lease-store.js');
  const result = store.releaseRoleLeaseSlot({ role, agentId, epoch });
  if (!result.ok) {
    emit(parsed.json, { v: 1, command: 'role.release', ok: false, role, agentId, epoch, reason: 'lock-unavailable' },
      'role release failed: the lease store lock stayed contended; retry shortly');
    return 1;
  }
  // ok mirrors the exit code: a refused release (another holder, a stale
  // epoch, or a vacant slot) used to print ok:true while exiting 1.
  emit(parsed.json, { v: 1, command: 'role.release', ok: result.released, role, agentId, epoch, released: result.released, ...(result.released ? {} : { reason: 'not-holder' }), lease: leaseJson(result.lease) },
    result.released ? `role released: ${role} is vacant (epoch ${epoch} closed)` : `role release refused: ${role} epoch ${epoch} is not held by ${agentId}`);
  return result.released ? 0 : 1;
}

export async function cmdRole(args: string[]): Promise<number> {
  const parsed = parseArgs(args);
  if (!parsed || parsed.help) {
    if (parsed?.help) console.log(`${ROLE_USAGE}\nCapability-slot leases for leader, planner and reviewer (docs/LEADER.md). decide resolves the slot through the live seat router and prints the leadership action; claim persists only what decide allows; heartbeat and release are epoch-fenced holder transitions under ~/.ashlr/routing/role-leases.json. Exit 0 success/read, 1 refused or store failure, 2 usage.`);
    else console.error(`error: invalid role arguments\n${ROLE_USAGE}`);
    return parsed?.help ? 0 : 2;
  }
  const verb = parsed.positional[0];
  const rest = { ...parsed, positional: parsed.positional.slice(1) };
  switch (verb) {
    case 'status': return parsed.positional.length === 1 ? cmdRoleStatus(rest) : usageError('`phm role status` takes no arguments; it lists every slot. Run `phm role status`.');
    case 'decide': return cmdRoleDecide(rest);
    case 'claim': return cmdRoleClaim(rest);
    case 'heartbeat': return cmdRoleHeartbeat(rest);
    case 'release': return cmdRoleRelease(rest);
    default: return usageError(verb === undefined
      ? 'Give `phm role` a subcommand. Start with `phm role status`.'
      : unknownSubcommandMessage('role', verb, ['status', 'decide', 'claim', 'heartbeat', 'release']));
  }
}
