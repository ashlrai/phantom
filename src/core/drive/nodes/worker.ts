import { validNodeTask } from './task.js';
import { spawn, spawnSync } from 'node:child_process';
import { lstatSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';

import { checkDriveExecutable } from '../script-bridge.js';
import type { JobClaim } from './index.js';
import { probeLocalModelCaps, type LocalLaneProbeDeps } from './local-model-caps.js';
import { callPool, type PoolConfig } from './pool-host.js';
import { NODE_HEARTBEAT_MS, isHostStats, validId } from './state.js';
import { nodeSlotBudget, readNodeCapacity, type NodeCapacity } from './capacity.js';
import { nodeBeatCapacity } from './capacity-sample.js';
import { hostSlots, type HostSlotLease } from './host-slots.js';
import { localPhmVersion, versionCap } from './phm-version.js';
import { lightRecipe, restockLight } from './light.js';
import { probeLocalAuth } from './auth-probe.js';
import { NODE_PROVIDERS, isNodeProvider, providerSessionEnv, resolveProviderBinary, type NodeProvider, type ProviderBinaries, type ProviderBinaryDeps } from './provider-binary.js';
import { probeRunnerPacks } from './runner-packs.js';
import { nodeProfile, profileAdmission } from './profiles.js';
import type { JobView } from './index.js';
import { sampleHostStats } from './capacity.js';

/** The per-provider verdict the bare join's reply names: `ok` the CLI's own
 * status command exited 0; `failed` it ran to a nonzero exit — a real signed-out
 * verdict; `unknown` it could not be spawned, was killed or timed out — never a
 * verdict; `absent` no allowlisted binary exists, so the check never ran. */
export type ProviderSignIn = 'ok' | 'failed' | 'unknown' | 'absent';
export interface ProviderProbe {
  provider: NodeProvider;
  /** The resolved absolute binary the check ran against; null when absent. */
  binary: string | null;
  signIn: ProviderSignIn;
}

/** Exit-code-only sign-in state of each provider's one resolved absolute binary —
 * the detailed form of probeProviderBinaries: same allowlist, same status
 * commands, same timeout and env, but keeps every provider's verdict instead of
 * dropping each non-ok lane. The join reply uses it to name a CLI that is
 * installed but not signed in (the most common first-run gap) instead of letting
 * "no sign-ins detected" read as "nothing installed". `providers` narrows the
 * probe to the providers a caller actually needs verdicts for — the node
 * status's advertised-cap check pays only for the providers its caps name. */
export function probeProviderStates(
  run: typeof spawnSync = spawnSync,
  binaryDeps: ProviderBinaryDeps = {},
  providers: readonly NodeProvider[] = NODE_PROVIDERS,
): ProviderProbe[] {
  const statusArgs: Record<NodeProvider, string[]> = { codex: ['login', 'status'], claude: ['auth', 'status', '--json'] };
  return providers.map(provider => {
    const binary = resolveProviderBinary(provider, binaryDeps);
    if (binary === null) return { provider, binary: null, signIn: 'absent' as const };
    const result = run(binary, statusArgs[provider], { timeout: 5000, stdio: 'ignore', shell: false,
      env: providerSessionEnv() });
    const signIn: ProviderSignIn = result.error || result.status === null ? 'unknown'
      : result.status === 0 ? 'ok' : 'failed';
    return { provider, binary, signIn };
  });
}

/** Exit-code-only sign-in check of each provider's one resolved absolute binary. No PATH lookup or auth-file reads. */
export function probeProviderBinaries(run: typeof spawnSync = spawnSync, binaryDeps: ProviderBinaryDeps = {}): ProviderBinaries {
  const found: ProviderBinaries = {};
  for (const probe of probeProviderStates(run, binaryDeps)) {
    if (probe.signIn === 'ok' && probe.binary !== null) found[probe.provider] = probe.binary;
  }
  return found;
}

/** Native sign-in checks plus the local oMLX lane plan. No auth-file reads, API tokens or output retention. */
export function probeNodeLanes(run: typeof spawnSync = spawnSync, localDeps: LocalLaneProbeDeps = {}, binaryDeps: ProviderBinaryDeps = {}): string[] {
  // Local model caps are planned, not probed: enabled config + RAM class + live headroom.
  return [...Object.keys(probeProviderBinaries(run, binaryDeps)), ...probeLocalModelCaps(localDeps)];
}

/** Two consecutive error results for one pack decline that pack for the rest of the session. */
export const PACK_FAILURE_LIMIT = 2;
export type RunnerErrorReason = 'pack-error' | 'codex-error' | 'runner-exit-nonzero';

/** Classifies a closed runner reply. Fenced runs stay `stopped`; error replies are never completions. */
export function classifyRunnerReply(code: number | null, fenced: boolean, stdout: string):
  { kind: 'ok'; resultRef: string } | { kind: 'error'; reason: RunnerErrorReason } | { kind: 'stopped' } {
  if (fenced) return { kind: 'stopped' };
  let reply: Record<string, unknown> | null = null;
  try {
    const parsed = JSON.parse(stdout) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) reply = parsed as Record<string, unknown>;
  } catch { /* unstructured output is not a result */ }
  if (reply && reply['packError'] !== undefined && reply['packError'] !== null && reply['packError'] !== false) return { kind: 'error', reason: 'pack-error' };
  if (reply && reply['codex'] === 'error') return { kind: 'error', reason: 'codex-error' };
  if (code !== 0) return { kind: 'error', reason: 'runner-exit-nonzero' };
  return reply && validId(reply['resultRef']) ? { kind: 'ok', resultRef: reply['resultRef'] as string } : { kind: 'stopped' };
}

/** Missing sentinels mean open; unreadable/unsafe control paths hold admission.
 * The runs root honors the fleet-wide ASHLR_RUNS_DIR override (absolute paths
 * only) — the same resolution the pause reader, fleet switches and the node
 * bridge's readiness check apply — so a relocated fleet's PAUSE/KILL still
 * reaches this gate instead of only the default home's copies. */
export function nodeStopped(): boolean {
  const override = process.env['ASHLR_RUNS_DIR'];
  const root = override !== undefined && isAbsolute(override) ? override : join(homedir(), '.ashlr-runs');
  for (const name of ['PAUSE', 'KILL']) {
    try { lstatSync(join(root, name)); return true; }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') return true; }
  }
  return false;
}

/** True when the pool's status read shows a live session under `config.node`.
 * `status` is a read verb the witness answers even while this origin is
 * demoted, so it can verify a session-less join reply's real cause; any
 * transport failure reads as "not live" and the join reply's own hold stands. */
function poolSessionLive(config: PoolConfig): boolean {
  try {
    const view = callPool(config, 'status', []).result as { nodes?: unknown };
    return Array.isArray(view.nodes) && view.nodes.some(entry =>
      typeof entry === 'object' && entry !== null &&
      (entry as { nodeId?: unknown }).nodeId === config.node &&
      (entry as { live?: unknown }).live === true);
  } catch { return false; }
}

/** One log line per cycle: every attempt that claimed a job keeps its own
 * entry; identical job-less outcomes (`{held:'attempt-unavailable'}` x 64,
 * `{pulled:false}` x 63) collapse into one entry with a `count`. */
export function collapseAttempts(attempts: readonly Record<string, unknown>[]): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  const counts = new Map<string, { entry: Record<string, unknown>; count: number }>();
  for (const entry of attempts) {
    if (typeof entry['jobId'] === 'string') { out.push(entry); continue; }
    const key = JSON.stringify(entry);
    const prior = counts.get(key);
    if (prior) { prior.count++; continue; }
    const group = { entry: { ...entry }, count: 1 };
    counts.set(key, group);
    out.push(group.entry);
  }
  for (const group of counts.values()) if (group.count > 1) group.entry['count'] = group.count;
  return out;
}

/** Trusted host runner receives references, never arbitrary commands from queue records.
 * Runner must sandbox provider work and fence any effects; it cannot publish. Diagnostics are
 * discarded. Only a bounded result reference is returned to primary custody.
 */
export async function runNodeWorker(config: PoolConfig, runner: string, light = false): Promise<Record<string, unknown>> {
  await checkDriveExecutable(runner);
  if (nodeStopped()) return { held: 'host-paused' };
  if (light && (config.node !== 'muse' || config.owner !== 'ashlr')) return { held: 'light-owner-node-mismatch' };
  // One admission (admission.ts) for every read: whole-host gates, this
  // node's RAM-scaled limits and its fleet-profile override, if any.
  const policy = profileAdmission(nodeProfile(config.node));
  const capacityNow = () => readNodeCapacity(light, { node: config.node, policy });
  const capacity = capacityNow();
  if (capacity.held) return { held: capacity.held, capacity };
  const auth = light ? probeLocalAuth() : undefined;
  const binaries: ProviderBinaries = light ? {} : probeProviderBinaries();
  const lanes = light ? ['light', 'comms', ...(auth === 'ok' ? ['gh'] : [])] : [...Object.keys(binaries), ...probeLocalModelCaps()];
  // Consecutive error results per pack in this session; a success resets the pack.
  const packFailures = new Map<string, number>();
  if (!lanes.length) return { held: 'no-local-provider-login' };
  const runnerPacks = light ? [] : probeRunnerPacks(runner);
  const capabilities = [...lanes, ...runnerPacks];
  const joined = callPool(config, 'join', ['--node', config.node, '--caps', [...capabilities, versionCap(localPhmVersion())].filter(Boolean).join(','), '--slots', String(capacity.slots)]);
  const session = joined.result['session'];
  if (!Number.isSafeInteger(session)) {
    // A session-less join reply is the witness holding this origin's admission
    // — {held:'inactive-runner'} on a demoted request (failover in flight, or
    // this host is not the active member). The live-session refusal never
    // arrives as a reply: it throws inside the witness and callPool surfaces
    // the masked failure, so 'node-already-live' may be claimed only after the
    // demoted-safe status read confirms a live session under this node id —
    // the primary path's refusal can hide behind the demoted backup fallback.
    if (poolSessionLive(config)) return { held: 'node-already-live' };
    const held = joined.result['held'];
    return { held: typeof held === 'string' && held !== '' ? held : 'join-refused',
      demoted: joined.demoted, active: joined.active };
  }
  const identity = ['--node', config.node, '--session', String(session)];
  // Optional observation must never become a new heartbeat/admission gate.
  const telemetry = (): string[] => {
    try {
      const sample = sampleHostStats(), json = JSON.stringify(sample);
      return isHostStats(sample) && json.length <= 64 * 1024 ? ['--host-stats', json] : [];
    } catch { return []; }
  };
  let active = 0, skipped = 0;
  const activeClaims = new Map<string, string>();
  const syncReplica = () => {
    void import('../../fleet/fleet-replica.js')
      .then(({ syncFleetReplica }) => syncFleetReplica({ claims: [...activeClaims.values()] }))
      .catch(() => undefined);
  };
  // Router slots include this session's active claims, not just the host's free slots.
  // A lease this attempt already owns is counted in both terms, so it is subtracted once.
  const routerSlots = (observed: NodeCapacity, owned = 0) => observed.held ? 0 : Math.min(capacity.slots, active + observed.slots - owned);
  // The pool's capacity sample does not accept CPU or host-slot holds yet. Those beats omit the
  // sample, so the router shows this host as unknown instead of refusing the whole heartbeat.
  const capacityReport = (observed: NodeCapacity, slots: number) => {
    const report = nodeBeatCapacity({ ...observed, slots });
    return report.sample ? ['--capacity', JSON.stringify(report.sample)] : [];
  };
  const usage = () => String(Math.min(1000, Math.round(active / capacity.slots * 1000)));
  // The batch fans out one attempt per slot, and each attempt's pool calls are
  // synchronous SSH round trips (each one boots `phm node rpc` on the witness).
  // When the first attempt learns something that holds for every sibling (the
  // queue is empty, the host is under pressure, it has no free host slot, or the
  // pool is unreachable), the remaining initial attempts reuse that answer instead
  // of repeating the round trips: a 64-slot host used to spend 64 to 128 SSH
  // spawns per cycle to learn one fact. It is set synchronously, before the
  // attempt's first await, so siblings started in the same tick see it.
  let batchHold: Record<string, unknown> | null = null;
  const holdBatch = (initial: boolean, result: Record<string, unknown>): Record<string, unknown> => {
    if (initial && batchHold === null) batchHold = result;
    return { ...result };
  };
  const attempt = async (initial: boolean): Promise<Record<string, unknown>> => {
    if (initial && batchHold !== null) { skipped++; return { ...batchHold }; }
    let admission: NodeCapacity;
    try {
      admission = capacityNow();
      const advertised = routerSlots(admission);
      callPool(config, 'beat', [...identity, ...telemetry(), ...capacityReport(admission, advertised), '--usage', usage(), '--slots', String(advertised), ...(auth ? ['--auth', auth] : [])]);
    } catch (error) {
      holdBatch(initial, { held: 'attempt-unavailable' });
      throw error;
    }
    if (admission.held) return holdBatch(initial, { held: admission.held, ...(admission.reason ? { reason: admission.reason } : {}) });
    let hostLease: HostSlotLease | null;
    try { hostLease = hostSlots().acquire(nodeSlotBudget(admission.ramBytes, policy)); }
    catch { return holdBatch(initial, { slots: 0, held: 'host-slots-unmeasured' }); }
    if (!hostLease) return holdBatch(initial, { slots: 0, held: 'host-slots-exhausted' });
    try { return await runAttempt(hostLease, initial); }
    finally { hostLease.release(); }
  };
  const runAttempt = async (hostLease: HostSlotLease, initial: boolean): Promise<Record<string, unknown>> => {
    let pulled: ReturnType<typeof callPool>;
    try { pulled = callPool(config, 'pull', identity); }
    catch (error) { holdBatch(initial, { held: 'attempt-unavailable' }); throw error; }
    if (pulled.demoted || !pulled.result['pulled']) return holdBatch(initial, { pulled: false });
    const claim = pulled.result['claim'] as JobClaim;
    const job = pulled.result['job'] as JobView;
    const jobCapacity = () => readNodeCapacity(light, { node: config.node, policy, ...(job.pack ? { pack: job.pack } : {}), lease: hostLease });
    const lease = [...identity, '--job', claim.jobId, '--token', String(claim.token), '--leader-token', String(claim.leaderToken)];
    // A claim we will not run is handed back at once; stranding it until expiry shows the job
    // as running while nothing executes. Only a permanent inability (`decline`) bars this session from
    // the job; transient holds (capacity, stop, lease-lost) leave it retryable. Best effort: an older
    // primary without `release` just expires.
    const refuse = (held: string, decline: boolean, extra: Record<string, unknown> = {}): Record<string, unknown> => {
      let released = false;
      try { released = callPool(config, 'release', decline ? [...lease, '--decline'] : lease).result['released'] === true; } catch { /* expiry fences it */ }
      return { held, ...extra, released };
    };
    if (job?.task !== undefined && (job.pack !== 'codex-file' || !validNodeTask(job.task))) return refuse('invalid-task', true);
    if (!validId(job?.id) || !Array.isArray(job.requires) || !job.requires.some(c => lanes.includes(c)) ||
        job.requires.some(c => !capabilities.includes(c)) || job.secrets.length || (light && !lightRecipe(job))) return refuse('unsupported-job', true);
    // A non-empty `packs` reply is the runner's own authoritative list: a job
    // pack it does not serve is a permanent inability, so decline now instead
    // of spawning a runner that can only answer pack-error (two strikes before
    // the session declines the pack). An empty probe stays ambiguous — an old
    // runner or a failed probe may still serve it — so the runner itself
    // remains the authority there.
    if (typeof job.pack === 'string' && job.pack.length > 0 && runnerPacks.length > 0 &&
        !runnerPacks.includes(`pack:${job.pack}`)) return refuse('unsupported-job', true);
    // A stopping node cannot run anything right now, but another session or a restart can: retryable.
    if (nodeStopped()) return refuse('unsupported-job', false);
    const packCapacity = jobCapacity();
    if (packCapacity.held) return refuse(packCapacity.held, false, { capacity: packCapacity });
    // Check immediately before spawn as well as throughout execution.
    const renewed = callPool(config, 'renew', lease);
    if (!renewed.result['expiresAt'] || renewed.demoted || jobCapacity().held) return refuse('lease-lost', false);
    const packKey = typeof job.pack === 'string' && job.pack ? job.pack : `job:${job.id}`;
    if ((packFailures.get(packKey) ?? 0) >= PACK_FAILURE_LIMIT) return refuse('pack-declined', true, { reason: 'pack-declined' });
    // Lane receipt: the exact absolute binary the probe signed in with, never a command.
    const providerBinaries = Object.fromEntries(job.requires.filter(isNodeProvider)
      .flatMap(provider => binaries[provider] ? [[provider, binaries[provider]]] : []));
    const reply = await new Promise<ReturnType<typeof classifyRunnerReply>>(resolve => {
      const child = spawn(runner, ['run'], { shell: false, detached: true,
        env: providerSessionEnv(), stdio: ['pipe', 'pipe', 'ignore'] });
      active++;
      const lane = job.requires.find(cap => lanes.includes(cap));
      if (lane) activeClaims.set(claim.jobId, lane);
      let fenced = false;
      const output: Buffer[] = [];
      let bytes = 0;
      const stop = () => {
        fenced = true;
        try {
          if (child.pid) process.kill(-child.pid, 'SIGKILL');
          else child.kill('SIGKILL');
        } catch { child.kill('SIGKILL'); }
      };
      child.stdout.on('data', (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > 4096) stop();
        else output.push(chunk);
      });
      process.once('SIGINT', stop);
      process.once('SIGTERM', stop);
      const timer = setInterval(() => {
        try {
          if (nodeStopped()) return stop();
          const observed = jobCapacity();
          if (observed.held) stop();
          const slots = routerSlots(observed, 1);
          callPool(config, 'beat', [...identity, ...telemetry(), ...capacityReport(observed, slots), '--usage', usage(), '--slots', String(slots)]);
          if (observed.held) return;
          const current = callPool(config, 'renew', lease);
          if (current.demoted || !current.result['expiresAt']) stop();
        } catch { stop(); }
      }, NODE_HEARTBEAT_MS);
      const deadline = setTimeout(stop, 30 * 60_000);
      child.on('error', () => { fenced = true; });
      child.stdin.on('error', stop);
      child.on('close', code => {
        clearInterval(timer); clearTimeout(deadline);
        process.off('SIGINT', stop); process.off('SIGTERM', stop);
        resolve(classifyRunnerReply(code, fenced, Buffer.concat(output).toString('utf8')));
      });
      try { child.stdin.end(JSON.stringify({ protocol: 'phm-node-worker/v1', job: pulled.result['job'], claim,
        ...(Object.keys(providerBinaries).length ? { providerBinaries } : {}) })); }
      catch { stop(); } // Retain the host slot until close even if writing stdin fails synchronously.
    });
    active--;
    activeClaims.delete(claim.jobId);
    if (reply.kind === 'stopped') return { completed: false, held: 'runner-stopped' };
    if (reply.kind === 'error') {
      // An error result returns the job to pending; the second consecutive failure hands it to another node.
      const failures = (packFailures.get(packKey) ?? 0) + 1;
      packFailures.set(packKey, failures);
      const decline = failures >= PACK_FAILURE_LIMIT;
      return { jobId: claim.jobId, completed: false, ...refuse('runner-error', decline, { reason: reply.reason, pack: packKey, failures }), declined: decline };
    }
    packFailures.delete(packKey);
    const completed = callPool(config, 'complete', [...lease, '--result', reply.resultRef]);
    return { jobId: claim.jobId, completed: completed.result['completed'] === true };
  };
  syncReplica();
  const replicaTimer = setInterval(syncReplica, 30_000);
  replicaTimer.unref();
  try {
    // A short light batch may finish between restock ticks. Fill its isolated slice
    // after joining too, so recurring workers do not depend on that race.
    if (light) restockLight((verb, args) => {
      const reply = callPool(config, verb, args);
      if (reply.demoted) throw new Error('Node admission demoted');
      return reply.result;
    }, true);
    // Keep one fenced node session until every slot settles; never leave while a sibling runs.
    // A retryable runner error gets one more pull in this session, so a repeat failure can decline.
    const slot = async (): Promise<Record<string, unknown>> => {
      const first = await attempt(true);
      if (first['held'] !== 'runner-error' || first['declined'] === true || first['released'] !== true) return first;
      return { ...await attempt(false), previous: first };
    };
    const settled = await Promise.allSettled(Array.from({ length: capacity.slots }, () => slot()));
    const attempts = settled.map(result => result.status === 'fulfilled' ? result.value : { held: 'attempt-unavailable' });
    return attempts.length === 1 ? attempts[0]! : { slots: capacity.slots, attempts: collapseAttempts(attempts),
      ...(skipped ? { skipped } : {}) };
  } finally {
    clearInterval(replicaTimer);
    try { callPool(config, 'leave', identity); } catch { /* expiry fences uncertain sessions */ }
  }
}
