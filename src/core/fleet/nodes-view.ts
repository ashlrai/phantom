/**
 * core/fleet/nodes-view.ts: one read-only row per known computer. Backs
 * `phm nodes [--json] [--can-take <lane>]` and the desktop Computers panel.
 *
 * It joins evidence that already exists and adds no registry of its own:
 * the sanitized tailnet reader (tailnet-peers.ts) says which computers are
 * reachable, and the node registry (drive/nodes, `NodesState`) says where a
 * Phantom node has a live heartbeat, what lanes it advertises and which jobs
 * it holds. Nothing is written, no SSH or network call is made beyond the
 * shared `tailscale status --json` read, and nothing throws. A fact that
 * cannot be confirmed is "unknown" plus a `reasons[]` entry.
 */
import { existsSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { ashlrHome } from '../cloud/store.js';
import { sampleHostStats } from '../drive/nodes/capacity.js';
import { joinHintCommand } from '../drive/nodes/commands.js';
import { readPoolConfig } from '../drive/nodes/pool-host.js';
import { jobBlockers, nodeCanAcceptWork, nodeCapacityView, NODE_OFFLINE_MS, routable } from '../drive/nodes/router.js';
import { isHostStats, isNodeCapacity, parseState, type HostStats, type NodeAuth, type NodeRecord, type NodesState } from '../drive/nodes/state.js';
import { compareReleaseVersions, isVersionCap, localPhmVersion, versionFromCaps, type DriftStatus } from '../drive/nodes/phm-version.js';
import { isLocalModelCap } from '../local-runtime/omlx/models.js';
import { readStableRegularFile } from '../util/stable-file-read.js';
import { aliasMatches } from './pool-reach.js';
import { NODE_HEALTH_FRESH_MS, readNodeHealthInventory, type PoolNodeHealthSample } from './node-health-inventory.js';
import type { NodeHealth, NodeParityGap } from './node-health-types.js';
import { remoteLaneCap } from './unfed-market.js';
import { sanitizeIdentityText, UNKNOWN } from './runtime-identity.js';
import { defaultTailnetPeersDeps, readTailnetPeers, type TailnetPeers, type TailnetPeersDeps } from './tailnet-peers.js';

type Unknown = typeof UNKNOWN;
/** `local`/`pool-witness` are the authority on this disk; `pool-mirror` is the primary's evidence copy;
 * `none` means no pool exists here; `elsewhere` means the list lives on another computer. */
type NodesRegistrySource = 'local' | 'pool-witness' | 'pool-mirror' | 'none' | 'elsewhere';
/** This computer's node-pool enrollment details: the owner scope and SSH aliases a new computer joins through. */
export interface NodesPoolJoin { owner: string; primary: string; backup: string }
export interface NodesRegistry {
  source: NodesRegistrySource;
  state: NodesState | null;
  selfNode: string | null;
  /** Pool enrollment details when this computer belongs to a node pool; null for the standalone registry. */
  pool: NodesPoolJoin | null;
}
type NodeStateCode = 'ready' | 'busy' | 'held' | 'offline' | 'not-running' | 'unknown';

export interface NodeRow {
  name: string;
  isSelf: boolean;
  reachable: boolean | Unknown;
  lastSeen: string | Unknown;
  /** Seconds since the newest Phantom heartbeat from that computer; "unknown" when none is on record. */
  heartbeatAgeSeconds: number | Unknown;
  /** A Phantom node on that computer has a live heartbeat in the registry. */
  phantom: 'running' | 'not-running' | 'busy' | Unknown;
  health?: NodeHealth;
  freeMemoryBytes: number | Unknown;
  /** Free memory as a whole percent of the total. */
  freeMemoryPercent: number | Unknown;
  /** Free bytes on the filesystem holding that computer's home directory, from
   * the same host-stats sample as the memory and CPU readings — beats carry it
   * every interval, so it is as fresh as they are. "unknown" where the sample
   * had no disk measurement (a statfs that failed, or a record from before the
   * field existed). Disk pressure is a named job hold (`held: disk-pressure`),
   * so the overview shows the number `phm nodes doctor`/`pool` already report. */
  diskFreeBytes: number | Unknown;
  /** One-minute load average. */
  load: number | Unknown;
  cpuHeadroomPercent: number | Unknown;
  lanes: string[] | Unknown;
  /** The gh-login verdict this computer's live sessions last reported — the
   * join that advertised `gh` or a `--probe-auth` beat. 'ok' when any live
   * session reports a working login, 'missing' when none does but a check
   * ran and refused, 'unknown' when no live session has reported (never
   * probed, or the check could not complete). Routing refuses gh jobs
   * without 'ok', so this is the same fence planRoutes applies. */
  auth: NodeAuth;
  /** IDs of jobs that computer holds a running claim on. */
  jobsRunning: string[] | Unknown;
  /** Routable jobs waiting in the owner scopes this computer's live node
   * sessions cover that at least one live session has no cap, auth or
   * decline fence on — the same eligibility `phm node status`'s openJobs and
   * an empty `pull` report, joined to the machine row so the fleet view shows
   * work waiting beside the slots and claims it already shows. "unknown"
   * where the registry cannot see the machine's jobs (the same coverage rule
   * `jobsRunning` applies) or no live session exists to evaluate fences
   * against — an offline or never-joined computer has no open work to
   * report, not a verified zero. */
  openJobs: number | Unknown;
  /** The fenced complement of `openJobs`: routable jobs inside the union of
   * this computer's live sessions' owner scopes that every covering live
   * session has at least one cap, auth or decline fence on — work waiting
   * that this computer's sessions cannot claim, so `openJobs: 0` beside a
   * nonzero count names a fenced queue while `openJobs: 0` with `jobs: 0`
   * reads an empty one. `jobs` counts fenced jobs while `caps`/`auth`/
   * `declined` count the fence kinds of each job's best-positioned covering
   * session — the one with fewest blockers, ties by node id then session —
   * and `capsNeeded` is the sorted union of required caps a `--caps`
   * rejoin could advertise, join-managed caps excluded — version-report
   * caps and the local-model lane caps the join's lane plan owns: the same
   * breakdown `phm node status`'s per-node `fenced` and an empty `pull`
   * report, joined to the machine row. "unknown" under the same coverage
   * rule `openJobs` follows: where the registry cannot see the machine's
   * jobs or no live session exists to evaluate fences against.
   * `capsLanePlan` names the local-model half `capsNeeded` excludes: the
   * sorted union of required local-model caps the lane plan owns, so a
   * fenced count with an empty `capsNeeded` still says which caps a
   * `phm node lanes` re-derivation — not a `--caps` paste — would serve.
   * `capsVersion` names the other join-managed half `capsNeeded` excludes:
   * the sorted union of required `phm-<version>` build caps, so the same
   * fenced count still says which build the node must run. */
  fencedJobs: { jobs: number; caps: number; auth: number; declined: number; capsNeeded: string[]; capsLanePlan?: string[]; capsVersion?: string[] } | Unknown;
  freeSlots: number | Unknown;
  /** Every live session on this computer joined without a `--slots` bound and
   * no measured beat has written one since — the standalone registry's
   * unbounded routing (`phm node status` reports the same state as
   * `slots=unbounded`). The router's slot check treats `slots === undefined`
   * as eligible, so `--can-take`/placement must count the machine even though
   * the free-slot COUNT stays `freeSlots: 'unknown'` — only a measured beat
   * writes it. Present only on the standalone (`local`) registry where every
   * live record is unbounded: a pool record without slots is unmeasured
   * evidence the host-capacity gate refuses, and a bounded sibling's claims
   * share the host budget, so mixed or pool sessions keep the conservative
   * unknown answer. */
  slotsUnbounded?: true;
  /** Every live session's heartbeat is older than the router's freshness
   * window: claim renewals keep `expiresAt` fresh without beating, so a node
   * working one job under `renew --watch` alone stays session-live — `phantom`
   * still reads 'running' and `jobsRunning`/`freeSlots` stay real — while
   * `planRoutes` offers it no NEW work. The same `heartbeatStale` verdict
   * `phm node status` prints as `live (heartbeat stale)` and an empty `pull`
   * reports. Present only while a session lives; `--can-take`, `nodes plan`,
   * `nodes offload`, the state words and `nodes doctor` all refuse it as a
   * taker of new work. */
  heartbeatStale?: true;
  stateCode: NodeStateCode;
  /** The same state in plain words. */
  state: string;
  /** True for this computer and any computer registered in the node list. False: seen on Tailscale only ("not joined"). */
  joined: boolean;
  /** The command that joins this computer to this computer's node pool; run it on that computer.
   * Null once joined, and when this computer has no node pool for it to join. */
  joinCommand: string | null;
  /** The `phm-<version>` build this computer's newest operative node record
   * advertised at join — the same observation `phm node status`/`list` and
   * `phm node self-update` read off the record's caps, surfaced here because
   * the fleet view filtered it out of `lanes` as build metadata. Absent when
   * no operative record carries a parseable version cap — a node that joined
   * before version reporting or never stamped one — never a guessed build. */
  phmVersion?: string;
  /** This computer's advertised build against this machine's running phm —
   * the same drift verdict `phm node status` annotates `phm=<status>` and
   * `phm node self-update` plans a rejoin for, applied per machine instead of
   * per node record. Set only for a CONFIRMED different build — 'behind' or
   * 'ahead' — so an absent field reads "not confirmed drift" (current,
   * unreported or unmeasurable), never a fabricated verdict; the same
   * absence-of-data rule contributor status's per-node `drift` follows. */
  drift?: Extract<DriftStatus, 'behind' | 'ahead'>;
  /** Median wall-clock time of this computer's completed node jobs over the
   * trailing 24 h — the same startedAt→completedAt evidence `planRoutes`
   * scores pool placement with, folded per host by `nodeCapacityView` and
   * attributed to the machine whose records carry that host id. Present only
   * when at least one completed job names this computer's host: unmeasured
   * is never a fabricated 0 ms. Placement advice ranks by it when present. */
  latency?: { samples: number; medianMs: number; windowMs: number };
}
/** The enrollment command a new computer runs to join this pool; null when no pool is configured here. */
export function poolJoinCommand(pool: NodesPoolJoin | null): string | null {
  return pool === null ? null : `phm node join --owner ${pool.owner} --primary ${pool.primary} --backup ${pool.backup}`;
}
export const NODES_SCHEMA = 'phantom.nodes-view.v1';
/** A Phantom heartbeat older than this means the computer is offline. */
const HEARTBEAT_OFFLINE_MS = 5 * 60_000;
export interface NodesView {
  schema: typeof NODES_SCHEMA;
  readOnly: true;
  schemaVersion: 1;
  asOf: string;
  self: string;
  registry: NodesRegistrySource | Unknown;
  nodes: NodeRow[];
  baseline?: { name: string; phmVersion: string | null };
  reasons: string[];
}
export interface NodesViewDeps {
  peers: TailnetPeersDeps;
  /** Read-only registry snapshot; may throw. */
  readRegistry(): NodesRegistry;
  /** This computer's own numeric sample; may throw. */
  localStats(): HostStats;
  hostName(): string;
  healthInventory?: () => PoolNodeHealthSample[];
  /** IANA zone for the clock in `state`; defaults to the local zone. */
  timeZone?: string;
  /** This machine's running phm build — the drift target each node's
   * advertised `phm-<version>` cap is compared against. Defaults to
   * localPhmVersion; a null/unparseable target leaves every node's drift
   * unmeasured (phmVersion still reports), never a guessed verdict. */
  phmVersion?: () => string | null;
}

/** A mirror older than this cannot prove a node stopped; its silence is unknown. */
const MIRROR_FRESH_MS = 120_000;

/** Registry disk fallback shared by the pool and doctor reports. */
export function registryDiskFree(registry: NodesRegistry | null, row: NodeRow, now: number): number | null {
  const state = registry?.state;
  if (!state || row.reachable === false || !Number.isFinite(now)) return null;
  if (registry.source === 'pool-mirror' && (state.observedAt > now || now - state.observedAt > MIRROR_FRESH_MS)) return null;
  const latest = state.nodes.flatMap(record => {
    const stats = record.hostStats;
    if (!nodeCanAcceptWork(record, now) || !isHostStats(stats) || stats.sampledAtMs <= 0 ||
        stats.sampledAtMs > now || now - stats.sampledAtMs >= NODE_OFFLINE_MS) return [];
    const matches = registry.source === 'local' ? row.isSelf
      : aliasMatches(record.nodeId, row.name) || (record.capacity && aliasMatches(record.capacity.hostId, row.name));
    return matches ? [stats] : [];
  }).sort((a, b) => b.sampledAtMs - a.sampledAtMs)[0];
  return latest?.diskFree ?? null;
}
const HELD_WORDS: Record<string, string> = {
  'memory-pressure': 'low memory', 'memory-unmeasured': 'memory not measured',
  'disk-pressure': 'low disk space', 'disk-unmeasured': 'disk not measured',
};
const MOBILE_OS = /^(?:ios|android|tvos)$/i;

/** A millisecond time as ISO text; "unknown" outside the representable range. */
const iso = (ms: number): string => (Math.abs(ms) <= 8.64e15 ? new Date(ms).toISOString() : UNKNOWN);

/** "10:42" today, "Nov 14 10:42" on another day; null when either time is unreadable. */
function clock(iso: string, now: Date, timeZone?: string): string | null {
  const at = new Date(iso);
  if (!Number.isFinite(at.getTime()) || !Number.isFinite(now.getTime())) return null;
  const part = (date: Date, options: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat('en-US', { timeZone, ...options }).format(date);
  const day = (date: Date) => part(date, { month: 'short', day: 'numeric' });
  const time = part(at, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  return day(at) === day(now) ? time : `${day(at)} ${time}`;
}

function headroom(stats: HostStats | undefined): Pick<NodeRow, 'freeMemoryBytes' | 'freeMemoryPercent' | 'diskFreeBytes' | 'load' | 'cpuHeadroomPercent'> {
  if (!stats || !isHostStats(stats)) return { freeMemoryBytes: UNKNOWN, freeMemoryPercent: UNKNOWN, diskFreeBytes: UNKNOWN, load: UNKNOWN, cpuHeadroomPercent: UNKNOWN };
  const load = stats.load[0];
  return {
    freeMemoryBytes: Math.round(stats.ramTotal - stats.ramUsed),
    freeMemoryPercent: stats.ramTotal > 0 ? Math.round((stats.ramTotal - stats.ramUsed) / stats.ramTotal * 100) : UNKNOWN,
    diskFreeBytes: stats.diskFree ?? UNKNOWN,
    load: load === null || load === undefined ? UNKNOWN : Math.round(load * 100) / 100,
    cpuHeadroomPercent: load === null || load === undefined || stats.cores.length === 0 ? UNKNOWN
      : Math.round(Math.max(0, Math.min(1, 1 - load / stats.cores.length)) * 100),
  };
}

interface Machine { name: string; isSelf: boolean; reachable: boolean | Unknown; lastSeen: string | Unknown; records: NodeRecord[]; sample?: PoolNodeHealthSample }

const physicalName = (name: string) => name.toLowerCase().replace(/\.local$/, '').replace(/[^a-z0-9]/g, '');
const sameName = (a: string, b: string) => aliasMatches(a, b) || (physicalName(a) !== '' && physicalName(a) === physicalName(b));
const namesOf = (sample: PoolNodeHealthSample) => [sample.node, ...sample.aliases];
const sampleFresh = (sample: PoolNodeHealthSample | undefined, now: number): sample is PoolNodeHealthSample =>
  sample !== undefined && Number.isFinite(now) && now - sample.stats.sampledAtMs >= -30_000 &&
    now - sample.stats.sampledAtMs <= NODE_HEALTH_FRESH_MS;
const signIns = (sample: PoolNodeHealthSample) => sample.logins.filter(login =>
  sample.stats.sampledAtMs - Date.parse(login.verifiedAt) <= NODE_HEALTH_FRESH_MS &&
  sample.stats.sampledAtMs >= Date.parse(login.verifiedAt)).map(login => login.site).sort();

function parityGap(baseline: PoolNodeHealthSample, peer: PoolNodeHealthSample): NodeParityGap {
  const missing = (expected: string[], present: string[]) => expected.filter(name => !present.includes(name)).sort();
  const { apps } = baseline.health;
  const currentApps = peer.health.apps;
  const baselineSignIns = signIns(baseline), peerSignIns = signIns(peer);
  const signInGap = missing(baselineSignIns, peerSignIns);
  return {
    apps: apps && currentApps ? missing(apps, currentApps) : null,
    clis: missing(baseline.clis, peer.clis),
    signIns: signInGap.every(site => peer.checkedLogins.includes(site)) ? signInGap : null,
  };
}

/** How many per-record rejoin commands the self row names inline before it
 * counts the rest and points at `phm node status` — past a few the state
 * words stop being a state and become a script, and that verb already prints
 * every node's rejoin on its own line. */
const STANDALONE_REJOIN_COMMANDS_SHOWN = 3;

/** The standalone rejoins for this computer's own expired sessions, one per
 * node record, newest heartbeat first. Each restores the profile its record
 * last advertised — owners, caps and the durable `--slots` bound
 * (slotsBound, the join/rejoin profile state) — through the same hint a
 * session-expired fix prints, so no suggested rejoin silently downgrades a
 * node. A record's effective `slots` stays out: measured capacity beats
 * write it (a hold reports 0), and restoring it would pin a transient
 * sample as if the operator had chosen the bound — the same rule
 * nodeProfile's projection and every other rejoin hint follows. Every form
 * ends in --watch: a bare join's session dies 30 s after its last beat, so
 * the command that restores "Phantom running" must also hold the session
 * live. With no record it is a first join, which needs no --node: join
 * defaults the id to the hostname. The standalone registry is single-host
 * authority — every record in it is a session this computer once ran,
 * whatever id it joined under — so a machine holding several records carries
 * several advertised profiles, and naming only one rejoin would silently
 * drop the rest's owners, caps and slot bounds while the row's lanes union
 * still claims them. */
function standaloneRejoins(records: NodeRecord[]): string[] {
  const sorted = [...records].sort((a, b) => b.heartbeatAt - a.heartbeatAt
    || (a.nodeId < b.nodeId ? -1 : a.nodeId > b.nodeId ? 1 : 0));
  if (sorted.length === 0) return ['phm node join --owner <scope> --watch'];
  return sorted.map(rec => joinHintCommand(rec.nodeId, { owners: rec.owners, caps: rec.caps, slots: rec.slotsBound }, { watch: true }));
}

/** The lane view of a record's advertised caps. `phm-<version>` is the
 * self-update build marker — observation metadata, not work a job can name —
 * so it stays in `caps` for drift checks but never lists or matches as a
 * lane here. */
const laneCaps = (record: NodeRecord): string[] => (record.caps ?? []).filter(cap => !isVersionCap(cap));

/** Pure join of the tailnet read, the registry snapshot and this computer's sample. */
function buildNodesView(
  peers: TailnetPeers, registry: NodesRegistry | null, local: { name: string; stats: HostStats | null },
  now: Date, options: { home?: string; timeZone?: string; runningVersion?: string | null; inventory?: PoolNodeHealthSample[] } = {},
): NodesView {
  const nowMs = now.getTime(), asOf = Number.isFinite(nowMs) ? now.toISOString() : UNKNOWN;
  const safe = (text: string) => sanitizeIdentityText(text, options.home ?? '').slice(0, 120);
  const reasons = [...peers.reasons];
  const state = registry?.state ?? null;
  const enroll = poolJoinCommand(registry?.pool ?? null);
  if (!registry) reasons.push('node list unreadable; Phantom status unknown');
  else if (registry.pool === null) reasons.push('no node pool on this computer: other computers cannot join its list (docs/NODES.md)');
  else if (registry.source === 'elsewhere') reasons.push('the node list lives on the pool primary: run `phm nodes` there');
  const mirrorStale = registry?.source === 'pool-mirror' && state !== null && nowMs - state.observedAt > MIRROR_FRESH_MS;
  if (mirrorStale) reasons.push(`pool mirror last updated ${clock(iso(state.observedAt), now, options.timeZone) ?? UNKNOWN}; newer node state unknown`);

  const selfName = peers.self !== UNKNOWN ? peers.self : safe(local.name.split('.')[0] ?? '') || UNKNOWN;
  const self: Machine = { name: selfName, isSelf: true, reachable: true, lastSeen: asOf, records: [] };
  const machines: Machine[] = [self];
  for (const peer of peers.peers) {
    if (peer.name === UNKNOWN || MOBILE_OS.test(peer.os) || machines.some(m => m.name.toLowerCase() === peer.name.toLowerCase())) continue;
    machines.push({ name: peer.name, isSelf: false, reachable: peer.online, lastSeen: peer.online === true ? asOf : peer.lastSeen, records: [] });
  }
  const samples = new Map<string, PoolNodeHealthSample>();
  for (const sample of options.inventory ?? []) {
    const previous = samples.get(sample.hardwareId);
    if (!previous || sample.stats.sampledAtMs > previous.stats.sampledAtMs) samples.set(sample.hardwareId, sample);
  }
  for (const sample of samples.values()) {
    const aliases = namesOf(sample);
    const matching = machines.filter(machine => machine.sample === undefined && aliases.some(name => sameName(name, machine.name)));
    const isSelf = sample.reach === 'local' || (registry?.selfNode === sample.node && matching.includes(self));
    const machine = isSelf ? self : matching.find(row => !row.isSelf)
      ?? { name: safe(sample.node), isSelf: false, reachable: UNKNOWN, lastSeen: UNKNOWN, records: [] };
    machine.sample = sample;
    for (const other of matching) {
      if (other === machine || other.isSelf) continue;
      if (other.reachable === true || machine.reachable === UNKNOWN) machine.reachable = other.reachable;
      machines.splice(machines.indexOf(other), 1);
    }
    if (sampleFresh(sample, nowMs)) machine.reachable = true;
    if (machine.lastSeen === UNKNOWN || Date.parse(machine.lastSeen) < sample.stats.sampledAtMs) {
      machine.lastSeen = iso(sample.stats.sampledAtMs);
    }
    if (!machines.includes(machine)) machines.push(machine);
  }

  // Group sessions by hardware inventory aliases or their measured host id.
  // Old worker-only ids are retired from the view once they can no longer
  // represent an active session. The router keeps its own fenced history.
  const localRegistry = registry?.source === 'local';
  const byMeasuredHost = new Map<string, Machine>();
  const records = [...(state?.nodes ?? [])].sort((a, b) => Number(Boolean(b.capacity?.hostId)) - Number(Boolean(a.capacity?.hostId)));
  for (const record of records) {
    const host = record.capacity?.hostId;
    const ids = [record.nodeId, host].filter((id): id is string => !!id);
    let machine = localRegistry || record.nodeId === registry?.selfNode ? self
      : machines.find(m => m.sample && ids.some(id => namesOf(m.sample!).some(name => sameName(id, name))))
        ?? (host ? byMeasuredHost.get(host.toLowerCase()) : undefined)
        ?? machines.find(m => ids.some(id => aliasMatches(id, m.name)));
    if (!machine) {
      if (record.expiresAt <= nowMs && nowMs - record.heartbeatAt > HEARTBEAT_OFFLINE_MS && /-w\d+$/i.test(record.nodeId)) continue;
      machine = { name: safe(record.nodeId), isSelf: false, reachable: UNKNOWN, lastSeen: iso(record.heartbeatAt), records: [] };
      machines.push(machine);
    }
    if (host) byMeasuredHost.set(host.toLowerCase(), machine);
    machine.records.push(record);
  }
  const baselineSample = registry?.pool
    ? [...samples.values()].find(sample => namesOf(sample).some(name => sameName(name, registry.pool!.primary)))
    : self.sample;
  const baseline = baselineSample ? { name: baselineSample.node, phmVersion: baselineSample.version } : undefined;

  // Per-machine execution latency: nodeCapacityView's completed-job fold
  // (the same evidence planRoutes scores pool placement with), keyed by the
  // host id each record's capacity sample reports — or its node id when the
  // record carries no sample, the hostOf rule the router and the claim
  // bridge share. A machine spanning host ids (a renamed host) takes the
  // entry with the most samples, ties by host id; a host the fold cannot
  // measure contributes nothing, so unmeasured stays absent — never a
  // fabricated 0 ms. Historical completions stay evidence even under a
  // stale mirror: they are real past executions, and `samples` reports how
  // much evidence the median rests on.
  const latencyByHost = new Map(nodeCapacityView(state, nowMs).map(host => [host.hostId, host.latency]));
  const machineLatency = (machine: Machine): NodeRow['latency'] => {
    let best: { hostId: string; samples: number; medianMs: number; windowMs: number } | undefined;
    for (const record of machine.records) {
      const hostId = isNodeCapacity(record.capacity) ? record.capacity.hostId : record.nodeId;
      const latency = latencyByHost.get(hostId);
      const medianMs = latency?.medianMs;
      if (latency === undefined || latency.samples === 0 || medianMs === null || medianMs === undefined) continue;
      if (best === undefined || latency.samples > best.samples || (latency.samples === best.samples && hostId < best.hostId)) {
        best = { hostId, samples: latency.samples, medianMs, windowMs: latency.windowMs };
      }
    }
    return best === undefined ? undefined : { samples: best.samples, medianMs: best.medianMs, windowMs: best.windowMs };
  };

  /** The command that brings this computer's Phantom back, or nothing when none exists here.
   * A pool member re-enrolls with bare `phm node join`; a computer new to the pool needs the
   * full enrollment command. The standalone registry is single-host, so only this computer
   * can rejoin it — and only with the node ids and owners its expired sessions recorded. */
  const rejoinWords = (machine: Machine): string => {
    if (!registry) return '';
    if (registry.pool !== null) {
      const cmd = machine.records.length ? 'phm node join' : enroll;
      return cmd ? `: run \`${cmd}\` ${machine.isSelf ? 'here' : 'there'}` : '';
    }
    if (!machine.isSelf) return '';
    const rejoins = standaloneRejoins(machine.records);
    // One record's rejoin is named verbatim. Several expired records are
    // several advertised profiles the row's lanes union covers, so each
    // record's rejoin is named — up to a few; past that the state words
    // would become a script, and `phm node status` already prints every
    // node's rejoin on its own line, so the overflow count points there.
    const shown = rejoins.slice(0, STANDALONE_REJOIN_COMMANDS_SHOWN);
    const more = rejoins.length - shown.length;
    const commands = shown.map(cmd => `\`${cmd}\``).join(', ');
    return `: run ${commands}${more > 0 ? ` +${more} more` : ''} here`
      + (more > 0 ? ' — `phm node status` names each node\'s rejoin' : '');
  };

  const nodes = machines.map((machine): NodeRow => {
    const live = machine.records.filter(record => !mirrorStale && record.expiresAt > nowMs);
    // Absence proves "not running" only where the registry could hold that
    // machine's record and the list is authoritative and current. The
    // standalone registry is single-host — every record in it is this
    // computer's session — so a tailnet peer's silence there says nothing
    // about whether its own Phantom runs; it stays unknown, the same answer
    // the 'none' and 'elsewhere' sources give. Pool registries are the fleet
    // roster and cover every machine.
    const covered = registry?.source !== 'local' || machine.isSelf;
    const silenceKnown = covered && (state !== null ? !mirrorStale : machine.isSelf && registry?.source === 'none');
    const sample = machine.sample;
    const fresh = sampleFresh(sample, nowMs);
    const routePhantom = live.length ? 'running' : silenceKnown ? 'not-running' : UNKNOWN;
    const phantom = fresh ? sample.health.daemon : sample ? (live.length ? 'running' : UNKNOWN) : routePhantom;
    // A claim counts only while the session that took it can still act on it:
    // unexpired claim, unexpired record on this machine, same node and session.
    // And only where this registry can hold the machine's claims at all — the
    // same coverage rule `phantom` applies: the standalone store is single-host,
    // so a tailnet peer's running jobs live in a registry this read cannot see.
    // Reporting an empty list there would claim the peer runs nothing; unknown
    // is the honest answer, like its Phantom status, lanes and free slots.
    const jobs = state === null || mirrorStale || !covered ? UNKNOWN : state.jobs.filter(job => {
      const claim = job.claim;
      return job.state === 'running' && claim !== undefined && claim.expiresAt > nowMs &&
        live.some(record => record.nodeId === claim.nodeId && record.session === claim.session);
    }).map(job => job.id).sort();
    // Session-live is not routing-live: a claim renewal keeps expiresAt
    // fresh without refreshing heartbeatAt, so a node working one job under
    // `renew --watch` alone stays live while planRoutes offers it nothing —
    // the same heartbeatStale verdict `phm node status` and an empty pull
    // print. phantom keeps saying 'running' (its claims are real) but no
    // readiness or placement verdict may call it ready for NEW work.
    const heartbeatStale = live.length > 0 && !live.some(record => nodeCanAcceptWork(record, nowMs));
    // Per-session running claims under the same liveness rule `jobs` applies.
    const claimsOn = (record: NodeRecord): number => state === null || mirrorStale ? 0 : state.jobs.filter(job => {
      const claim = job.claim;
      return job.state === 'running' && claim !== undefined && claim.expiresAt > nowMs &&
        claim.nodeId === record.nodeId && claim.session === record.session;
    }).length;
    let slots: number | Unknown;
    if (!(live.length && live.every(record => record.slots !== undefined) && jobs !== UNKNOWN)) slots = UNKNOWN;
    else if (localRegistry) {
      // The standalone store is single-host authority: every live record is a
      // session on this computer sharing one physical slot budget, so free
      // slots are the tightest per-session remainder — the same rule pool
      // workers on one hostId follow — never the sum of advertised bounds.
      slots = Math.max(0, Math.min(...live.map(record => Math.max(0, (record.slots ?? 0) - claimsOn(record)))));
    } else if (state?.pool === undefined && machine.sample === undefined) {
      slots = Math.max(0, live.reduce((sum, record) => sum + (record.slots ?? 0), 0) - jobs.length);
    } else {
      // Pool workers on one physical host share a single measured slot budget:
      // each session's advertised bound already includes that shared free
      // space, so summing bounds counts the host's free slots once per session.
      // Collapse records sharing a measured capacity hostId to the tightest
      // remaining bound (slots minus that session's own claims); records with
      // no sample keep their own advertised bound.
      const byHost = new Map<string, number>();
      let total = 0;
      for (const record of live) {
        const remaining = Math.max(0, (record.slots ?? 0) - claimsOn(record));
        const hostId = machine.sample?.hardwareId ?? (isNodeCapacity(record.capacity) ? record.capacity.hostId : null);
        if (hostId === null) total += remaining;
        else byHost.set(hostId, Math.min(byHost.get(hostId) ?? remaining, remaining));
      }
      slots = Math.max(0, total + [...byHost.values()].reduce((sum, free) => sum + free, 0));
    }
    // Open work this computer's live sessions could claim and its fenced
    // complement, in one pass over the same eligibility `phm node status`'s
    // openJobs and an empty `pull` report: a routable job inside the union of
    // the live records' owner scopes is open when at least one covering
    // record has no cap, auth or decline fence, and fenced when every
    // covering record has at least one — deduplicated across sessions so a
    // job two live records could both take counts once either way. Unknown
    // under the same coverage rule `jobs` applies, and when no live session
    // exists to evaluate fences against: an offline or expired node has no
    // open work to report, not a verified zero.
    const jobCounts = state === null || mirrorStale || !covered || live.length === 0 ? null : (() => {
      let open = 0, fenced = 0;
      const fencedBy = { caps: 0, auth: 0, declined: 0 };
      const capsNeeded = new Set<string>();
      const capsLanePlan = new Set<string>();
      const capsVersion = new Set<string>();
      for (const job of state.jobs) {
        const owner = job.owner;
        if (owner === undefined || !routable(job, nowMs)) continue;
        const covering = live.filter(record => record.owners?.includes(owner) === true);
        if (covering.length === 0) continue;
        if (covering.some(record => jobBlockers(record, job).length === 0)) { open++; continue; }
        fenced++;
        // The fence kinds and needed caps come from the covering session
        // closest to taking the job — fewest blockers, ties by node id then
        // session — so the row names one coherent fix (that session's
        // --caps rejoin) rather than mixing blockers across sessions whose
        // fences could never combine into a single claim.
        const best = covering
          .map(record => ({ record, blockers: jobBlockers(record, job) }))
          .sort((a, b) => a.blockers.length - b.blockers.length
            || (a.record.nodeId < b.record.nodeId ? -1 : a.record.nodeId > b.record.nodeId ? 1 : 0)
            || a.record.session - b.record.session)[0]!;
        for (const b of best.blockers) {
          const kind = b.split(':')[0];
          if (kind === 'caps') {
            fencedBy.caps++;
            if (b.startsWith('caps:')) {
              for (const cap of b.slice(5).split(',')) {
                if (isLocalModelCap(cap)) capsLanePlan.add(cap);
                else if (isVersionCap(cap)) capsVersion.add(cap);
                else capsNeeded.add(cap);
              }
            }
          } else if (kind === 'auth') fencedBy.auth++;
          else if (kind === 'declined') fencedBy.declined++;
        }
      }
      return { open, fenced: { jobs: fenced, caps: fencedBy.caps, auth: fencedBy.auth,
        declined: fencedBy.declined, capsNeeded: [...capsNeeded].sort(),
        ...(capsLanePlan.size ? { capsLanePlan: [...capsLanePlan].sort() } : {}),
        ...(capsVersion.size ? { capsVersion: [...capsVersion].sort() } : {}) } };
    })();
    const openJobs = jobCounts === null ? UNKNOWN : jobCounts.open;
    const fencedJobs = jobCounts === null ? UNKNOWN : jobCounts.fenced;
    // Unbounded standalone routing: every live session carries no slot bound,
    // so planRoutes' `slots === undefined` eligibility routes work here even
    // though the free-slot count stays unknown until a measured beat writes
    // it. Pool records without slots are unmeasured evidence (the host gate
    // refuses them), and a bounded sibling's claims share the host budget, so
    // the flag needs the local registry and an all-unbounded live set.
    const slotsUnbounded = localRegistry && live.length > 0 && live.every(record => record.slots === undefined);
    const held = live.map(record => record.capacity?.held).find(Boolean);
    const newest = [...live].sort((a, b) => b.heartbeatAt - a.heartbeatAt)[0];
    const joined = machine.isSelf || sample !== undefined || machine.records.length > 0;
    const newestBeat = machine.records.reduce((max, record) => Math.max(max, record.heartbeatAt), Number.NEGATIVE_INFINITY);
    const heartbeatAgeSeconds = Number.isFinite(newestBeat) && Number.isFinite(nowMs) ? Math.max(0, Math.round((nowMs - newestBeat) / 1000)) : UNKNOWN;
    // A remote computer seen only through the registry, whose last heartbeat is over 5 minutes old, is offline.
    const silent = !machine.isSelf && machine.reachable === UNKNOWN && heartbeatAgeSeconds !== UNKNOWN && heartbeatAgeSeconds * 1000 > HEARTBEAT_OFFLINE_MS;
    let stateCode: NodeStateCode, words: string;
    if (machine.reachable === false || silent) {
      stateCode = 'offline';
      const since = machine.lastSeen === UNKNOWN ? null : clock(machine.lastSeen, now, options.timeZone);
      words = since === null ? 'offline' : `offline since ${since}`;
    } else if (fresh && sample.health.admission.verdict === 'held') {
      stateCode = 'held'; words = `holding (${sample.health.admission.reason ?? 'host admission'})`;
    } else if (phantom === 'busy' && !live.length) {
      stateCode = 'busy'; words = `Phantom busy (${sample?.health.daemonReason ?? 'daemon status timed out'})`;
    } else if (routePhantom === 'running') {
      // A stale heartbeat means the router offers no NEW work even though
      // the session and its claims live on: 'ready for work' would certify
      // the one thing it cannot do, so that verdict demotes to unknown —
      // the same "cannot confirm" code the unmeasured-slots branch uses.
      // held/busy stay truthful (the claims and holds are real) and carry
      // the clause so the fleet view never reads a stale node as taking
      // work once its slots free up.
      const stale = heartbeatStale ? '; heartbeat stale' : '';
      if (held || slots === 0 && jobs.length === 0) { stateCode = 'held'; words = `holding: ${HELD_WORDS[held ?? ''] ?? 'no job slots open'}${stale}`; }
      else if (slots === 0) { stateCode = 'busy'; words = `busy: ${jobs.length} ${jobs.length === 1 ? 'job' : 'jobs'} running, no free slots${stale}`; }
      else if (machine.reachable !== true || slots === UNKNOWN) {
        stateCode = UNKNOWN; words = `Phantom running; ${machine.reachable !== true ? 'reachability' : 'free slots'} unknown${stale}`;
      } else if (heartbeatStale) {
        stateCode = UNKNOWN; words = 'Phantom running; heartbeat stale — the router offers it no new work until it beats again';
      } else { stateCode = 'ready'; words = 'ready for work'; }
    } else if (phantom === 'running') {
      stateCode = UNKNOWN;
      words = 'Phantom running; no live router session';
    } else if (phantom === 'not-running') {
      stateCode = machine.reachable === true ? 'not-running' : UNKNOWN;
      words = machine.reachable === true ? `reachable but Phantom not running${rejoinWords(machine)}` : 'not seen on the network; Phantom not running';
    } else {
      stateCode = UNKNOWN;
      words = machine.reachable === true ? 'reachable; Phantom status unknown' : 'unknown';
    }
    // The advertised build marker is per operative record, like lanes: the
    // newest live session's claim when one is live, else the newest record on
    // file — a machine's sessions share one install, so the freshest
    // advertisement is the build it currently reports. Only a CONFIRMED
    // different build marks drift (compareReleaseVersions' null gate keeps an
    // unparseable target or version from reading as 'current'), matching the
    // per-node rule contributor status and self-update apply.
    const operative = live.length ? live : machine.records;
    const buildRecord = operative.reduce<NodeRecord | undefined>((a, b) => a === undefined || b.heartbeatAt > a.heartbeatAt ? b : a, undefined);
    const phmVersion = (fresh ? sample.version : null) ?? (buildRecord ? versionFromCaps(buildRecord.caps ?? []) : null);
    const targetVersion = baseline ? baseline.phmVersion : samples.size ? null : options.runningVersion;
    const order = phmVersion === null || targetVersion === null || targetVersion === undefined
      ? null : compareReleaseVersions(phmVersion, targetVersion);
    const drift: NodeRow['drift'] = order === null || order === 0 ? undefined : order < 0 ? 'behind' : 'ahead';
    const latency = machineLatency(machine);
    return {
      name: machine.name, isSelf: machine.isSelf, reachable: silent ? false : machine.reachable, lastSeen: machine.lastSeen, heartbeatAgeSeconds, phantom,
      ...headroom(fresh ? sample.stats : machine.isSelf ? local.stats ?? undefined : newest?.hostStats),
      ...(sample ? { health: { ...sample.health, daemon: phantom, daemonReason: fresh ? sample.health.daemonReason : null,
        sampledAt: iso(sample.stats.sampledAtMs), stale: !fresh,
        clis: sample.clis, signedIn: signIns(sample),
        parity: fresh && sampleFresh(baselineSample, nowMs) ? parityGap(baselineSample, sample) : null } } : {}),
      lanes: machine.records.length ? [...new Set((live.length ? live : machine.records).flatMap(laneCaps))].sort() : UNKNOWN,
      // The gh fence routing applies is per live session: one 'ok' session
      // can take gh work even when a sibling session never probed, so the
      // row reports 'ok' on any live ok, 'missing' when a check ran and
      // refused but none passed, and 'unknown' when nothing live reported.
      auth: live.some(record => record.auth === 'ok') ? 'ok'
        : live.some(record => record.auth === 'missing') ? 'missing' : 'unknown',
      jobsRunning: jobs, openJobs, fencedJobs, freeSlots: slots,
      ...(slotsUnbounded ? { slotsUnbounded: true as const } : {}),
      ...(heartbeatStale ? { heartbeatStale: true as const } : {}),
      stateCode, state: words,
      joined, joinCommand: joined ? null : enroll,
      ...(phmVersion === null ? {} : { phmVersion }),
      ...(drift === undefined ? {} : { drift }),
      ...(latency === undefined ? {} : { latency }),
    };
  });
  nodes.sort((a, b) => Number(b.isSelf) - Number(a.isSelf) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return { schema: NODES_SCHEMA, readOnly: true, schemaVersion: 1, asOf, self: selfName, registry: registry?.source ?? UNKNOWN, nodes, ...(baseline ? { baseline } : {}), reasons };
}

/** The oMLX cap family a node advertises for local-model work: `omlx` plus
 * per-tier `omlx-<tier>` caps. The whitelist is LOCAL_MODEL_CAPS in
 * local-runtime/omlx/models.ts — the same list the lane planner advertises
 * from and the catalog calls "caps a node may advertise; anything else named
 * omlx-* is not ours" — so a hand-typed `--caps omlx-typo` never counts as
 * local-model readiness. Runner packs advertise as `pack:<name>`, which the
 * prefix could never claim anyway. */

/** True when an advertised node cap serves `lane`. Provider lanes share their
 * cap name; `local-model` is the doctor/`--can-take` report name for the oMLX
 * family the worker actually publishes, so it is served by `omlx` caps —
 * never by the category name itself or a `pack:*` runner cap. */
export function capServesLane(cap: string, lane: string): boolean {
  return lane === 'local-model' ? isLocalModelCap(cap) : cap === lane;
}

/** The lane names a `--can-take`/placement query matches advertised caps
 * under: the name itself plus the remote cap a market lane resolves to through
 * the same remoteLaneCap map the claim bridge, `phm nodes plan` and the fleet
 * resource plan share — so `codex-personal` finds the `codex` computers a
 * codex-personal job would actually be offered to instead of answering "no
 * computer" while the plan assigns it. A lane that only runs on this host or
 * on an API key resolves to no remote cap and keeps the direct match only, and
 * `local-model` keeps its oMLX-family match through capServesLane. */
function canTakeLaneNames(lane: string): readonly string[] {
  const remote = remoteLaneCap(lane);
  return remote === null || remote === lane ? [lane] : [lane, remote];
}

/** Require confirmed reachability, free slots and a live advertisement for the lane.
 * A standalone machine whose live sessions are all slot-unbounded takes work
 * the router would route (`slots === undefined` is eligible in planRoutes)
 * even though its free-slot count reads unknown — `slotsUnbounded` carries
 * that verdict; every other unknown count stays untakeable. A machine whose
 * live sessions all have stale heartbeats (`heartbeatStale`) is session-live
 * but routing-dead — claim renewals keep it alive without beating, so
 * planRoutes offers it no new work — and never qualifies, the same fence
 * `phm node status`'s `live (heartbeat stale)` verdict draws. */
export function nodesThatCanTake(view: NodesView, lane: string): NodeRow[] {
  const names = canTakeLaneNames(lane);
  // `gh` is the one advertised cap routing also fences on the node's own
  // login verdict: a job that requires gh lands only where a live session
  // reported auth 'ok' (jobBlockers in drive/nodes/router.ts, the same check
  // the ready-bridge's hasAuth applies before it offers a row). A computer
  // advertising the cap with a missing or unverified login can never take
  // that work, so the placement answer must not count it either.
  const needsGhAuth = names.includes('gh');
  return view.nodes.filter(node => node.reachable === true && node.lanes !== UNKNOWN
    && node.heartbeatStale !== true
    && (node.stateCode === 'ready'
        ? typeof node.freeSlots === 'number' && node.freeSlots > 0
        : node.slotsUnbounded === true)
    && (!needsGhAuth || node.auth === 'ok')
    && node.lanes.some(cap => names.some(name => capServesLane(cap, name))));
}

interface NodePlacement {
  lane: string;
  node: string | null;
  target: 'remote' | 'local' | 'none';
  reason: 'remote-ready' | 'local-only' | 'local-fallback' | 'no-ready-node';
  explanation: string;
}

/** This computer's advertised agent-CLI caps that `check` cannot back — the
 * same live re-check `phm node join` (unverifiedCaps), `phm node
 * status`/`list` (unverified-caps=) and `phm nodes doctor` already pay, so the
 * fleet overview stops being the one surface where a cap installed nowhere
 * reads as ready. Only self rows are checked: a peer's binaries live on that
 * computer — its own doctor probe owns that evidence — so testing its caps
 * against this filesystem would mislabel. `check` is the caller's
 * file-presence probe (unverifiedCliCaps bound to binary deps), injected so
 * this module stays pure. Returns node name -> missing caps; empty when
 * nothing is unverified or no self row advertises lanes. */
export function selfUnverifiedCaps(view: NodesView, check: (caps: readonly string[]) => string[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const node of view.nodes) {
    if (!node.isSelf || node.lanes === UNKNOWN) continue;
    const missing = check(node.lanes);
    if (missing.length > 0) out.set(node.name, missing);
  }
  return out;
}

/** planRoutes' fallback mean for unmeasured hosts: the mean of the measured
 * medians (each clamped to at least 1 ms — a real 0 ms sample still counts
 * as one) across these candidates, or 1 when none is measured, which leaves
 * a free-slots-only ranking untouched. Each candidate contributes once. */
export function placementNeutralMs(candidates: readonly { latency?: { medianMs: number } }[]): number {
  const measured = candidates.flatMap(candidate => candidate.latency === undefined ? [] : [Math.max(1, candidate.latency.medianMs)]);
  return measured.length === 0 ? 1 : measured.reduce((a, b) => a + b, 0) / measured.length;
}

/** planRoutes' pool score for one placement candidate — free slots per
 * median execution millisecond; an unmeasured candidate scores at
 * `neutralMs`, the candidate set's mean. */
export function placementScore(freeSlots: number, medianMs: number | undefined, neutralMs: number): number {
  return freeSlots / Math.max(1, medianMs ?? neutralMs);
}

/** Pure placement advice for a selected lane; reserves nothing and grants no execution authority. */
export function chooseNodeForLane(view: NodesView, lane: string, options: { localOnly?: boolean } = {}): NodePlacement {
  const ready = nodesThatCanTake(view, lane);
  // planRoutes' measured-throughput score — free slots per median execution
  // ms, unmeasured computers at the ready set's mean — so the suggestion
  // names the computer the router's own latency-aware pick would choose.
  // With no measured median anywhere the score is free slots and the order
  // is the pre-latency one; ties keep that order: more free slots, then name.
  const neutral = placementNeutralMs(ready);
  // A slots-unbounded standalone node is takeable but carries no measured
  // free-slot count, so it cannot win the throughput ranking on evidence it
  // lacks: measured candidates always sort ahead and the unbounded ones keep
  // name order among themselves. (In the standalone registry the unbounded
  // row is this computer's own, so this only orders hand-built views.)
  const byName = (a: NodeRow, b: NodeRow) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
  const measured = ready.filter(node => typeof node.freeSlots === 'number')
    .sort((a, b) => placementScore(Number(b.freeSlots), b.latency?.medianMs, neutral)
      - placementScore(Number(a.freeSlots), a.latency?.medianMs, neutral)
      || Number(b.freeSlots) - Number(a.freeSlots) || byName(a, b));
  const unbounded = ready.filter(node => typeof node.freeSlots !== 'number').sort(byName);
  const ranked = [...measured, ...unbounded];
  const remote = options.localOnly ? undefined : ranked.find(node => !node.isSelf);
  if (remote) return { lane, node: remote.name, target: 'remote', reason: 'remote-ready',
    explanation: ranked.some(node => node.latency !== undefined)
      ? 'Ready remote computer; best measured speed first (free slots per median job ms), then free slots, then name.'
      : 'Ready remote computer; most free slots first, then name.' };
  const local = ready.find(node => node.isSelf);
  if (!local) return { lane, node: null, target: 'none', reason: 'no-ready-node',
    explanation: options.localOnly ? 'This computer is not ready for this lane.' : 'No computer is ready for this lane.' };
  const localOnly = options.localOnly || view.nodes.every(node => node.isSelf);
  return { lane, node: local.name, target: 'local', reason: localOnly ? 'local-only' : 'local-fallback',
    explanation: localOnly ? 'Using this computer; placement is local only.' : 'Using this computer; no remote computer is ready for this lane.' };
}

/** Read every source through its seam and join; never throws. */
export function readNodesView(deps: NodesViewDeps): NodesView {
  const attempt = <T>(read: () => T): T | null => { try { return read(); } catch { return null; } };
  const now = attempt(() => deps.peers.now()) ?? new Date(Number.NaN);
  const peers = attempt(() => readTailnetPeers(deps.peers))
    ?? { asOf: UNKNOWN, self: UNKNOWN, peers: [], reasons: ['tailscale unavailable or status unreadable'] };
  // The drift target is this machine's running build, read once through the
  // same never-throws seam as every other source: an absent or throwing
  // phmVersion dep leaves every node's drift unmeasured, never a guessed
  // verdict — the advertised phmVersion still reports either way.
  const runningVersion = deps.phmVersion === undefined ? null : attempt(() => deps.phmVersion!());
  return buildNodesView(peers, attempt(() => deps.readRegistry()), { name: attempt(() => deps.hostName()) ?? '', stats: attempt(() => deps.localStats()) },
    now, { home: attempt(() => deps.peers.homeDir()) ?? '', timeZone: deps.timeZone, runningVersion,
      inventory: deps.healthInventory ? attempt(deps.healthInventory) ?? [] : [] });
}

/** The registry file this computer holds, read without a lock, a write or a mkdir. */
export function readNodesRegistry(): NodesRegistry {
  const config = readPoolConfig();
  const selfNode = config?.node ?? null;
  const pool = config === null ? null : { owner: config.owner, primary: config.primary, backup: config.backup };
  if (config?.role === 'worker') return { source: 'elsewhere', state: null, selfNode, pool };
  const [directory, file, source] = !config ? ['nodes', 'nodes.json', 'local'] as const
    : config.role === 'backup' ? ['node-pool', 'nodes.json', 'pool-witness'] as const
      : ['node-pool', 'primary-mirror.json', 'pool-mirror'] as const;
  const root = join(ashlrHome(), directory), path = join(root, file);
  if (!existsSync(path)) return { source: config ? 'elsewhere' : 'none', state: null, selfNode, pool };
  const limit = 16 * 1024 * 1024;
  const read = readStableRegularFile(path, { anchorPath: root, maxFileBytes: limit, remainingBytes: limit });
  if (!read.ok) throw new Error('Node list unreadable');
  return { source, state: parseState(JSON.parse(read.text)), selfNode, pool };
}

export function defaultNodesViewDeps(): NodesViewDeps {
  return { peers: defaultTailnetPeersDeps(), readRegistry: readNodesRegistry, localStats: sampleHostStats, hostName: hostname, phmVersion: localPhmVersion, healthInventory: readNodeHealthInventory };
}
