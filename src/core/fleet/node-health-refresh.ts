import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { readMacApps } from '../apps-known.js';
import { serviceStatus, type ServiceStatusResult } from '../daemon/service.js';
import { sampleHostStats, readNodeCapacity, NODE_DISK_FLOOR_BYTES } from '../drive/nodes/capacity.js';
import { nodeSampleHostId } from '../drive/nodes/capacity-sample.js';
import { localPhmVersion } from '../drive/nodes/phm-version.js';
import type { PoolConfig } from '../drive/nodes/pool-host.js';
import { binaryCandidates, executableFile, installedAgentClis, providerSessionEnv } from '../drive/nodes/provider-binary.js';
import { callNodeSsh } from '../drive/nodes/ssh.js';
import { probeProviderStates } from '../drive/nodes/worker.js';
import { readMacMemoryDiagnostics } from '../run/host-headroom.js';
import { scrubSecrets } from '../util/scrub.js';
import { readStableRegularFile } from '../util/stable-file-read.js';
import { NODE_HEALTH_FRESH_MS, saveNodeHealthSample, type PoolNodeHealthSample } from './node-health-inventory.js';

type SampleHealth = PoolNodeHealthSample['health'];

export function daemonHealth(status: ServiceStatusResult): Pick<SampleHealth, 'daemon' | 'daemonReason'> {
  if (status.probeTimeoutMs !== undefined) return { daemon: 'busy', daemonReason: `daemon status timed out after ${status.probeTimeoutMs} ms` };
  if (status.running) return { daemon: 'running', daemonReason: null };
  if (status.runtimeState === 'unknown' || status.registrationState === 'unknown') return { daemon: 'unknown', daemonReason: null };
  return { daemon: 'not-running', daemonReason: null };
}

function nativeText(binary: string, args: string[]): string {
  const result = spawnSync(binary, args, { encoding: 'utf8', timeout: 1_500, killSignal: 'SIGKILL',
    maxBuffer: 128 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
  return result.error || result.status !== 0 ? '' : result.stdout;
}

export function inMacGuiSession(): boolean {
  return process.platform === 'darwin' && nativeText('/bin/launchctl', ['managername']).trim() === 'Aqua';
}

function hardwareId(): string | null {
  const uuid = nativeText('/usr/sbin/ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice'])
    .match(/"IOPlatformUUID"\s*=\s*"([0-9A-F-]{36})"/i)?.[1];
  return uuid ? createHash('sha256').update('phantom-node:' + uuid.toLowerCase()).digest('hex').slice(0, 32) : null;
}
function statusExit(binary: string, args: string[]): number | null {
  const result = spawnSync(binary, args, { timeout: 3_000, killSignal: 'SIGKILL', stdio: 'ignore', env: providerSessionEnv() });
  return result.error ? null : result.status;
}

function loginInventory(at: string): Pick<PoolNodeHealthSample, 'clis' | 'logins' | 'checkedLogins'> {
  const clis = new Set(installedAgentClis());
  const checkedLogins: string[] = [];
  const logins: PoolNodeHealthSample['logins'] = [];
  const record = (site: string, exit: number | null) => {
    if (exit === null) return;
    checkedLogins.push(site);
    if (exit === 0) logins.push({ site, verifiedAt: at });
  };
  for (const probe of probeProviderStates()) {
    if (probe.binary) clis.add(probe.provider);
    record(probe.provider, probe.signIn === 'ok' ? 0 : ['failed', 'absent'].includes(probe.signIn) ? 1 : null);
  }
  for (const [name, binary, args] of [
    ['cursor', 'cursor-agent', ['status']], ['gh', 'gh', ['auth', 'status']],
  ] as const) {
    const path = binaryCandidates(binary).find(executableFile);
    if (path) clis.add(name);
    record(name, path ? statusExit(path, [...args]) : 1);
  }
  clis.add('phm');
  return { clis: [...clis].sort(), logins, checkedLogins };
}

function readDispatchAdmission(now: number): Pick<SampleHealth, 'admission' | 'dispatchSlots'> | null {
  const root = process.env['ASHLR_RUNS_DIR'] ?? join(homedir(), '.ashlr-runs');
  const file = readStableRegularFile(join(root, 'queue', 'admission.json'), { anchorPath: root,
    maxFileBytes: 64 * 1024, remainingBytes: 64 * 1024 });
  if (!file.ok) return null;
  try {
    const raw = JSON.parse(file.text);
    const age = now - Date.parse(raw.ts);
    if (raw.schema !== 'dispatchd.admission.v2' || typeof raw.admit !== 'boolean' || !Number.isFinite(age) ||
        age < -30_000 || age > NODE_HEALTH_FRESH_MS) return null;
    const reason = typeof raw.reason === 'string'
      ? scrubSecrets(raw.reason).replace(/[^a-zA-Z0-9 .(),:/%-]+/g, ' ').trim().slice(0, 160) : null;
    const slots = Number.isSafeInteger(raw.cap) && raw.cap >= 0 && Number.isSafeInteger(raw.running) && raw.running >= 0
      ? { used: raw.running, free: raw.admit ? Math.max(0, raw.cap - raw.running) : 0 } : undefined;
    return { admission: { verdict: raw.admit ? 'open' : 'held', reason: reason || null },
      ...(slots ? { dispatchSlots: slots } : {}) };
  } catch { return null; }
}

/** Only the Aqua job probes app and provider status. RPC accepts its observation
 * on the configured primary and never runs host or login probes. */
export async function refreshNodeHealth(config: PoolConfig): Promise<{ local: boolean; primary: boolean }> {
  if (!inMacGuiSession()) return { local: false, primary: false };
  const id = hardwareId();
  if (!id) return { local: false, primary: false };
  const stats = sampleHostStats();
  const appList = await readMacApps({ lastActions: () => ({ source: 'unavailable', skipped: 0, actions: new Map() }) });
  const apps = (key: 'installed' | 'running') => appList.apps.some(app => app[key] === null)
    ? null : appList.apps.filter(app => app[key]).map(app => app.id).sort();
  const memory = readMacMemoryDiagnostics();
  const capacity = readNodeCapacity();
  const dispatch = readDispatchAdmission(Date.now());
  const admission = capacity.held ? { verdict: 'held' as const, reason: capacity.held }
    : dispatch?.admission ?? { verdict: 'open' as const, reason: null };
  const slots = dispatch?.dispatchSlots;
  const aliases = [nodeSampleHostId(), ...['ComputerName', 'LocalHostName'].map(key =>
    nodeSampleHostId(() => nativeText('/usr/sbin/scutil', ['--get', key]).trim()))];
  if (config.role === 'primary') aliases.push(config.primary);
  if (config.role === 'backup') aliases.push(config.backup);
  const sample: PoolNodeHealthSample = {
    node: config.node, kind: 'mac', reach: 'local', hardwareId: id,
    aliases: [...new Set(aliases.filter(alias => /^[A-Za-z0-9]/.test(alias)))],
    stats, version: localPhmVersion(), load: { load1: stats.load[0] ?? null, loadMax: Math.max(1, stats.cores.length * 2) },
    ...loginInventory(new Date(stats.sampledAtMs).toISOString()),
    health: { ...daemonHealth(serviceStatus()), ...(slots ? { dispatchSlots: { ...slots, free: admission.verdict === 'held' ? 0 : slots.free } } : {}),
      swapUsedGiB: memory?.swapGb ?? null,
      cpuCount: stats.cores.length || null, diskFloorBytes: NODE_DISK_FLOOR_BYTES, admission, apps: apps('installed'), runningApps: apps('running') },
  };
  const local = saveNodeHealthSample(sample, 'local');
  if (!local || config.role === 'primary') return { local, primary: local };
  try {
    const result = callNodeSsh(config.primary, { kind: 'node-health', sample });
    return { local, primary: (result as { accepted?: unknown } | null)?.accepted === true };
  } catch { return { local, primary: false }; }
}
