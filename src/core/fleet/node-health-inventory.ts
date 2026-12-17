import { homedir } from 'node:os';
import { join } from 'node:path';
import { isHostStats, type HostStats } from '../drive/nodes/state.js';
import { poolsDirectory, withPoolsLock, writePoolFile } from '../pools/files.js';
import { metadataName, poolNodeSchema, readPoolNodes, type PoolNode } from '../pools/nodes.js';
import { isCanonicalIsoTimestamp } from '../usage/resource-usage-types.js';
import { scrubSecrets } from '../util/scrub.js';
import type { NodeHealth } from './node-health-types.js';

export const NODE_HEALTH_FRESH_MS = 3 * 60_000;
const RETAIN_MS = 30 * 24 * 60 * 60_000;

export interface PoolNodeHealthSample {
  node: string;
  kind: 'mac';
  reach: 'local' | 'ssh' | 'tailscale';
  hardwareId: string;
  aliases: string[];
  clis: string[];
  logins: { site: string; verifiedAt: string }[];
  /** Status commands that produced a definite exit code, for parity. */
  checkedLogins: string[];
  load: { load1: number | null; loadMax: number };
  stats: HostStats;
  version: string | null;
  health: Omit<NodeHealth, 'sampledAt' | 'stale' | 'clis' | 'signedIn' | 'parity'>;
}

const object = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const nonnegative = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const safeLabel = (value: unknown): value is string => metadataName.safeParse(value).success;
const site = (value: unknown): value is string => typeof value === 'string' && /^[a-z0-9][a-z0-9.-]{0,252}$/.test(value) && scrubSecrets(value) === value;
const labels = (value: unknown): value is string[] => Array.isArray(value) && value.length <= 64 && value.every(safeLabel);
const maybeLabels = (value: unknown) => value === null || labels(value);
const maybeNumber = (value: unknown) => value === null || nonnegative(value);
const safeReason = (value: unknown) => value === null || (typeof value === 'string' && value.length <= 160 &&
  /^[a-zA-Z0-9 .(),:/%-]+$/.test(value) && scrubSecrets(value) === value);

/** Project incoming data onto the inventory schema, keeping agent output and
 * arbitrary extra fields out of the persisted inventory and desktop API. */
export function parseNodeHealthSample(raw: unknown): PoolNodeHealthSample | null {
  if (!object(raw) || raw.kind !== 'mac' || !safeLabel(raw.node) || !labels(raw.aliases) || !labels(raw.clis) ||
      !labels(raw.checkedLogins) || !isHostStats(raw.stats) || !Array.isArray(raw.logins) || raw.logins.length > 128 ||
      !raw.logins.every(login => object(login) && site(login.site) && typeof login.verifiedAt === 'string' && isCanonicalIsoTimestamp(login.verifiedAt)) ||
      typeof raw.hardwareId !== 'string' || !/^[0-9a-f]{32}$/.test(raw.hardwareId) ||
      !(raw.version === null || typeof raw.version === 'string' && /^\d{1,8}\.\d{1,8}\.\d{1,8}(?:-[a-zA-Z0-9.-]{1,48})?$/.test(raw.version)) ||
      !object(raw.health)) return null;
  const { health, stats } = raw;
  const { admission, dispatchSlots } = health;
  if (typeof health.daemon !== 'string' || !['running', 'not-running', 'busy', 'unknown'].includes(health.daemon) ||
      !safeReason(health.daemonReason) || !maybeNumber(health.swapUsedGiB) ||
      !nonnegative(health.diskFloorBytes) || !maybeLabels(health.apps) || !maybeLabels(health.runningApps) ||
      (dispatchSlots !== undefined && (!object(dispatchSlots) || !nonnegative(dispatchSlots.used) || !nonnegative(dispatchSlots.free))) ||
      !object(admission) || typeof admission.verdict !== 'string' || !['open', 'held', 'unknown'].includes(admission.verdict) || !safeReason(admission.reason)) return null;
  const evidence = health as PoolNodeHealthSample['health'];
  return {
    node: raw.node, kind: 'mac', reach: raw.reach === 'local' || raw.reach === 'tailscale' ? raw.reach : 'ssh',
    hardwareId: raw.hardwareId, aliases: raw.aliases, clis: raw.clis, checkedLogins: raw.checkedLogins,
    logins: (raw.logins as PoolNodeHealthSample['logins']).map(({ site, verifiedAt }) => ({ site, verifiedAt })),
    stats, load: { load1: stats.load[0] ?? null, loadMax: Math.max(1, stats.cores.length * 2) }, version: raw.version,
    health: { daemon: evidence.daemon, daemonReason: evidence.daemonReason, swapUsedGiB: evidence.swapUsedGiB,
      cpuCount: stats.cores.length || null, diskFloorBytes: evidence.diskFloorBytes,
      apps: evidence.apps, runningApps: evidence.runningApps,
      ...(evidence.dispatchSlots ? { dispatchSlots: { used: evidence.dispatchSlots.used, free: evidence.dispatchSlots.free } } : {}),
      admission: { verdict: evidence.admission.verdict, reason: evidence.admission.reason } },
  };
}

function inventorySample(row: PoolNode): PoolNodeHealthSample | null {
  return object(row.health) ? parseNodeHealthSample({ ...row.health, node: row.node, kind: row.kind, reach: row.reach,
    clis: row.clis, logins: row.logins }) : null;
}

export function readNodeHealthInventory(home = homedir()): PoolNodeHealthSample[] {
  try { return readPoolNodes(home).nodes.flatMap(row => inventorySample(row) ?? []); }
  catch { return []; }
}

export function saveNodeHealthSample(raw: unknown, reach: PoolNodeHealthSample['reach'], home = homedir(), now = Date.now()): boolean {
  const sample = parseNodeHealthSample(raw);
  if (!sample || sample.stats.sampledAtMs > now + 30_000 || sample.stats.sampledAtMs < now - NODE_HEALTH_FRESH_MS) return false;
  const dir = poolsDirectory(home);
  return withPoolsLock(dir, () => {
    const inventory = readPoolNodes(home);
    const matches = inventory.nodes.filter(row => inventorySample(row)?.hardwareId === sample.hardwareId);
    const named = inventory.nodes.find(row => row.node === sample.node);
    if (reach !== 'local' && (named?.reach === 'local' || matches.some(row => row.reach === 'local'))) return false;
    const previous = matches.flatMap(row => inventorySample(row) ?? []);
    if (previous.some(row => row.stats.sampledAtMs >= sample.stats.sampledAtMs)) return true;
    const aliases = [...new Set([...sample.aliases, ...previous.flatMap(row => [row.node, ...row.aliases])])].slice(0, 64);
    const found = matches[0] ?? (named && !inventorySample(named) ? named : undefined);
    const keep = inventory.nodes.filter(row => {
      if (matches.includes(row) || row.node === sample.node) return false;
      const health = inventorySample(row);
      return !health || health.stats.sampledAtMs >= now - RETAIN_MS;
    });
    if (keep.length >= 128) return false;
    const { node, kind, load, clis, logins, reach: _reach, ...health } = sample;
    const observed = new Set(sample.checkedLogins);
    const retained = (found?.logins ?? []).filter(login => !observed.has(login.site) &&
      !logins.some(current => current.site === login.site));
    const row = poolNodeSchema.parse({
      node, kind, reach, load, clis, logins: [...logins, ...retained].slice(0, 128), secrets: found?.secrets ?? [],
      health: { ...health, aliases },
    });
    writePoolFile(join(dir, 'nodes.json'), { ...inventory, nodes: [...keep, row] });
    return true;
  });
}
