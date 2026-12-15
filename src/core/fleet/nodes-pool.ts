/**
 * core/fleet/nodes-pool.ts: the joined Macs as one pool. Backs `phm nodes pool [--json]`,
 * GET /api/verse/fleet/nodes/pool and the Machines card on the desktop and phone Home.
 *
 * It only joins what `phm nodes` (the computers view), the plan's slot rule and the offload
 * setting already know; it measures, writes and launches nothing. A fact nobody measured is
 * "unknown", never zero: an unknown slot count is left out of the total and the total says so.
 * The offload setting lives on each Mac's own disk, so only this Mac's is known here.
 */
import { nodeHealthFacts } from './node-health-types.js';
import { readOffloadEnabled } from './nodes-offload.js';
import { planNode } from './nodes-plan.js';
import { readNodesView, registryDiskFree, type NodeRow, type NodesView, type NodesViewDeps } from './nodes-view.js';
import { UNKNOWN } from './runtime-identity.js';
import { NODES_POOL_SCHEMA, seenWords, type NodesPool, type PoolNode, type PoolStatus } from './nodes-pool-types.js';

export { NODES_POOL_SCHEMA, type NodesPool, type PoolNode, type PoolOffload, type PoolStatus, seenWords } from './nodes-pool-types.js';

type Unknown = typeof UNKNOWN;
interface NodesPoolDeps { view: NodesViewDeps; readOffload?: () => boolean }

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const gb = (bytes: number) => Math.round(bytes / 1e8) / 10;

/** Pure. `disk` maps a Mac's name to its free disk in bytes where someone measured it. */
export function buildNodesPool(view: NodesView, extra: { disk?: ReadonlyMap<string, number | null>; selfOffload: boolean | null }): NodesPool {
  const nodes = view.nodes.map((row: NodeRow): PoolNode => {
    const status: PoolStatus = row.reachable === true ? 'online' : row.reachable === false || row.stateCode === 'offline' ? 'offline' : UNKNOWN;
    const disk = row.health && !row.health.stale && row.diskFreeBytes !== UNKNOWN ? row.diskFreeBytes : extra.disk?.get(row.name) ?? null;
    return {
      name: row.name, isSelf: row.isSelf, status,
      freeSlots: planNode(row).suggested_slots, jobsRunning: row.jobsRunning,
      load: row.load, freeMemoryBytes: row.freeMemoryBytes, freeMemoryPercent: row.freeMemoryPercent,
      freeDiskGb: disk === null ? UNKNOWN : gb(disk),
      offload: row.isSelf ? (extra.selfOffload === null ? UNKNOWN : extra.selfOffload ? 'on' : 'off') : UNKNOWN,
      lastSeen: row.lastSeen, state: row.state,
      ...(row.phmVersion ? { phmVersion: row.phmVersion } : {}), ...(row.drift ? { drift: row.drift } : {}),
      ...(row.health ? { health: row.health, phantom: row.phantom } : {}),
    };
  });
  // A Mac that is not online offers nothing; an online Mac with unmeasured slots is counted apart.
  const online = nodes.filter(n => n.status === 'online');
  const freeSlots = online.reduce((sum, n) => sum + (typeof n.freeSlots === 'number' ? n.freeSlots : 0), 0);
  const slotsUnknown = online.filter(n => n.freeSlots === UNKNOWN).length;
  const jobsRunning = nodes.reduce((sum, n) => sum + (n.jobsRunning === UNKNOWN ? 0 : n.jobsRunning.length), 0);
  // Same rule as slotsUnknown: an online Mac whose running count the registry
  // cannot say stays out of the sum, and the total says how many were skipped
  // instead of letting the remainder read as the whole pool's count.
  const jobsUnknown = online.filter(n => n.jobsRunning === UNKNOWN).length;
  const line = `${plural(nodes.length, 'Mac')}, ${plural(freeSlots, 'free slot')}${slotsUnknown ? ` (${slotsUnknown} not measured)` : ''}`;
  return { schema: NODES_POOL_SCHEMA, readOnly: true, schemaVersion: 1, asOf: view.asOf, nodes, ...(view.baseline ? { baseline: view.baseline } : {}),
    total: { macs: nodes.length, online: online.length, freeSlots, slotsUnknown, jobsRunning, jobsUnknown, line }, reasons: view.reasons };
}

/** Read every source through its seam and join; never throws. */
export function readNodesPool(deps: NodesPoolDeps): NodesPool {
  const attempt = <T>(read: () => T): T | null => { try { return read(); } catch { return null; } };
  const view = readNodesView(deps.view);
  const registry = attempt(() => deps.view.readRegistry());
  const now = Date.parse(view.asOf);
  const disk = new Map(view.nodes.map(row => [row.name, row.isSelf ? (row.diskFreeBytes === UNKNOWN ? null : row.diskFreeBytes) : registryDiskFree(registry, row, now)]));
  return buildNodesPool(view, { disk, selfOffload: attempt(deps.readOffload ?? readOffloadEnabled) });
}

const MARK: Record<PoolStatus, string> = { online: '●', offline: '○', unknown: '?' };
const unknownOr = <T>(value: T | Unknown, show: (known: T) => string): string => (value === UNKNOWN ? 'unknown' : show(value as T));
const JOB_NAMES = 3;

function jobsWords(jobs: string[] | Unknown): string {
  if (jobs === UNKNOWN) return 'running unknown';
  if (!jobs.length) return 'running nothing';
  return `running ${jobs.slice(0, JOB_NAMES).join(', ')}${jobs.length > JOB_NAMES ? ` +${jobs.length - JOB_NAMES} more` : ''}`;
}

/** One Mac's facts as short plain phrases, in the order people read them. Shared by the CLI line and the Home card. */
export function poolParts(node: PoolNode, asOf: string | Unknown): string[] {
  return [
    node.freeSlots === UNKNOWN ? 'free slots unknown' : plural(node.freeSlots, 'free slot'),
    jobsWords(node.jobsRunning),
    ...(node.health ? [`used slots ${unknownOr(node.jobsRunning, jobs => String(jobs.length))}`] : []),
    `load ${unknownOr(node.load, String)}`,
    `memory free ${unknownOr(node.freeMemoryBytes, b => `${(b / 1024 ** 3).toFixed(1)} GB`)}`,
    `disk free ${unknownOr(node.freeDiskGb, g => `${g} GB`)}`,
    `offload ${node.offload}`,
    seenWords(node.lastSeen, asOf),
    ...(node.phmVersion ? [`phm ${node.phmVersion}${node.drift ? ` ${node.drift}` : ''}`] : []),
    ...(node.health ? nodeHealthFacts(node.health) : []),
  ];
}

export function poolLine(node: PoolNode, asOf: string | Unknown): string {
  return [`${MARK[node.status]} ${node.name}${node.isSelf ? ' (this Mac)' : ''}: ${node.status}`, ...poolParts(node, asOf)].join(' | ');
}

export function poolText(pool: NodesPool): string {
  if (!pool.nodes.length) return ['No Macs known. Run `phm node join` on each Mac.', ...pool.reasons.map(r => `note: ${r}`)].join('\n');
  const self = pool.nodes.find(n => n.isSelf);
  const offload = self ? `Offload is ${self.offload === UNKNOWN ? 'unknown' : self.offload} on this Mac.` : '';
  // The headline reports utilization, not just capacity: how many jobs the
  // Macs that report are running, and how many Macs stay silent about it —
  // the same reporting/silent split the Machines card's summary uses. A Mac
  // whose running count is unknown adds nothing to the total and is named
  // here, so a partial count never reads as the whole pool's. "Not reporting"
  // counts the same set total.jobsUnknown reports — online Macs whose count
  // is unmeasured: an offline Mac holds no live claims, so its count is
  // known-empty rather than unmeasured, and an unconfirmed one is named by
  // its own status; counting either here would double-count them and
  // overstate the uncertainty the parenthetical exists to bound.
  const reporting = pool.nodes.filter(n => Array.isArray(n.jobsRunning));
  const silent = pool.nodes.filter(n => n.status === 'online' && !Array.isArray(n.jobsRunning)).length;
  const jobs = pool.total.jobsRunning;
  const jobsPhrase = reporting.length === 0 ? 'running jobs unknown'
    : `${plural(jobs, 'job')} running${silent > 0 ? ` (${plural(silent, 'Mac')} not reporting)` : ''}`;
  return [`${pool.total.line}, ${jobsPhrase}. ${offload}`.trim(), '', ...pool.nodes.map(n => poolLine(n, pool.asOf)), ...pool.reasons.map(r => `note: ${r}`)].join('\n');
}
