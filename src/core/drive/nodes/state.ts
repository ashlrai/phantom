import { scrubSecrets } from '../../util/scrub.js';
import { validNodeTask } from './task.js';
import type { NodeCapacity } from './capacity.js';
import type { LeaderLease, NodeSession, QueueJobV1 } from './queue-v1.js';
import { isNodeAppList, type NodeAppStatus } from './app-status.js';

/** Local-auth status as observed by the node itself; never a credential. */
export type NodeAuth = 'ok' | 'missing' | 'unknown';

export const NODE_HEARTBEAT_MS = 3_000;
export interface NodeCapacitySample extends NodeCapacity { hostId: string; sampledAtMs: number }

export function isNodeCapacity(v: unknown): v is NodeCapacitySample {
  if (!object(v)) return false;
  return Object.keys(v).sort().join() === 'held,hostId,ramBytes,sampledAtMs,slots' && validId(v.hostId) && scrubSecrets(v.hostId) === v.hostId &&
    integer(v.sampledAtMs) && v.sampledAtMs > 0 && integer(v.ramBytes) && v.ramBytes > 0 &&
    integer(v.slots) && v.slots <= 64 &&
    (v.held === null || ['memory-unmeasured', 'memory-pressure', 'disk-unmeasured', 'disk-pressure'].includes(String(v.held))) &&
    (v.held === null || v.slots === 0);
}

export interface NodeRecord extends NodeSession {
  capacity?: NodeCapacitySample;
  heartbeatAt: number;
  expiresAt: number;
  /** Owner scopes this node belongs to. */
  owners?: string[];
  /** Advertised capabilities. */
  caps?: string[];
  /** Live load in permille (0-1000), self-reported on each heartbeat. */
  usage?: number;
  /** Maximum concurrent claims; zero holds admission. Missing preserves legacy routing. */
  slots?: number;
  /** The durable bound a join (or rejoin) advertised through `--slots`. A
   * measured beat never lifts it: the effective `slots` stays at or under this
   * ceiling until a rejoin replaces the profile. Absent leaves the node
   * unbounded — the measured sample alone decides what it advertises. A beat's
   * own `--slots` is per-beat and never writes this, so the `--slots 0` an
   * unreportable hold sends cannot pin the node held. */
  slotsBound?: number;
  auth?: NodeAuth;
  /** Optional numeric host observation; legacy records have no telemetry. */
  hostStats?: HostStats;
}

export interface NodesState {
  version: 'drive.nodes.v1';
  sequence: number;
  observedAt: number;
  nodes: NodeRecord[];
  leader: LeaderLease | null;
  jobs: QueueJobV1[];
  /** One designated backup serializes admission for both hosts. */
  pool?: { primary: string; backup: string; active: 'primary' | 'backup'; epoch: number; heartbeatAt: number };
}

export function emptyState(): NodesState {
  return { version: 'drive.nodes.v1', sequence: 0, observedAt: 0, nodes: [], leader: null, jobs: [] };
}

export function validId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.:/-]{0,199}$/.test(value);
}

/** Job id the node runner can execute. A plain id is stored as
 * `node-work/<id>/` and `node-results/<id>.json`, so it matches the runner's
 * one-segment charset (JOB_DIR in contrib/mac/node-runner.mjs and
 * codex-pack.ts): letters, digits, `.`, `_`, `-`, 120 characters, no `/` and
 * no `:`. The bridge form `ready:<key>:<attempt>` is the exception the
 * runner accepts and rewrites into that charset; the attempt must be a
 * safe integer, the same bound deriveJobDirectoryId enforces. The whole id
 * still has to pass validId, because parseState keeps the wider charset for
 * stored jobs: a legacy id this rule refuses must stay readable so it can
 * be withdrawn. */
const RUNNER_JOB_DIR = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,119}$/;
const READY_BRIDGE_JOB_ID = /^ready:(?:[a-zA-Z0-9][a-zA-Z0-9_.-]{0,199}):([0-9]{1,16})$/;

export function validJobId(value: unknown): value is string {
  if (!validId(value)) return false;
  if (RUNNER_JOB_DIR.test(value)) return true;
  const attempt = READY_BRIDGE_JOB_ID.exec(value)?.[1];
  return attempt !== undefined && Number.isSafeInteger(Number(attempt));
}

export function validCap(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z0-9][a-z0-9_.:-]{0,63}$/.test(value);
}

/** Secret references are SCREAMING_SNAKE names, which keeps pasted values out. */
export function validSecretName(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(value);
}

function list(value: unknown, ok: (v: unknown) => boolean): boolean {
  return Array.isArray(value) && value.length <= 64 && value.every(ok) && new Set(value).size === value.length;
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function integer(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/** Reject corrupt or unknown authority state, never reset its fencing counter. */
export function parseState(value: unknown): NodesState {
  const fail = (): never => { throw new Error('Invalid drive nodes state'); };
  if (!object(value) || value.version !== 'drive.nodes.v1' || !integer(value.sequence) ||
      !integer(value.observedAt) || !Array.isArray(value.nodes) || !Array.isArray(value.jobs)) return fail();
  const sequence = value.sequence;
  if (value.pool !== undefined && (!object(value.pool) || !validId(value.pool.primary) ||
      !validId(value.pool.backup) || value.pool.primary === value.pool.backup ||
      !['primary', 'backup'].includes(String(value.pool.active)) || !integer(value.pool.epoch) ||
      value.pool.epoch < 1 || value.pool.epoch > sequence || !integer(value.pool.heartbeatAt) || value.pool.heartbeatAt > value.observedAt)) return fail();
  const token = (v: unknown): boolean => integer(v) && v > 0 && v <= sequence;
  const session = (v: Record<string, unknown>): boolean => validId(v.nodeId) && token(v.session);
  const lease = (v: Record<string, unknown>): boolean => session(v) && token(v.token) && integer(v.expiresAt);
  if (!value.nodes.every(n => object(n) && session(n) && integer(n.heartbeatAt) && integer(n.expiresAt) &&
    (n.owners === undefined || list(n.owners, validId)) && (n.caps === undefined || list(n.caps, validCap)) &&
    (n.usage === undefined || (integer(n.usage) && n.usage <= 1000)) &&
    (n.slots === undefined || (integer(n.slots) && n.slots <= 64)) &&
    (n.slotsBound === undefined || (integer(n.slotsBound) && n.slotsBound <= 64)) &&
    (n.capacity === undefined || isNodeCapacity(n.capacity)) &&
    (n.auth === undefined || ['ok', 'missing', 'unknown'].includes(String(n.auth))))) return fail();
  if (new Set(value.nodes.map(n => n.nodeId)).size !== value.nodes.length) return fail();
  if (value.leader !== null && (!object(value.leader) || !lease(value.leader))) return fail();
  if (!value.jobs.every(j => object(j) && validId(j.id) &&
    (j.owner === undefined || validId(j.owner)) && (j.requires === undefined || list(j.requires, validCap)) &&
    (j.declined === undefined || (Array.isArray(j.declined) && j.declined.length <= 16 && j.declined.every(token))) &&
    (j.pack === undefined || validId(j.pack)) && (j.secrets === undefined || list(j.secrets, validSecretName)) &&
    (j.task === undefined || (j.pack === 'codex-file' && validNodeTask(j.task))) &&
    ['pending', 'running', 'completed'].includes(String(j.state)) &&
    (j.executionHostId === undefined || validId(j.executionHostId)) &&
    (j.startedAt === undefined || integer(j.startedAt)) && (j.completedAt === undefined || integer(j.completedAt)) &&
    (j.enqueuedAt === undefined || integer(j.enqueuedAt)) &&
    (j.result === undefined || typeof j.result === 'string') &&
    (j.producerWithdrawn === undefined || (j.producerWithdrawn === true && j.state === 'completed')) &&
    (j.state !== 'completed' || typeof j.result === 'string') &&
    (j.state === 'pending' ? j.claim === undefined : object(j.claim) && lease(j.claim) &&
      j.claim.jobId === j.id && token(j.claim.leaderToken)))) return fail();
  if (new Set(value.jobs.map(j => j.id)).size !== value.jobs.length) return fail();
  return value as unknown as NodesState;
}

export interface NodesStore {
  /** Synchronous, serializable, durable on success; throw without resetting on failure. */
  transaction<T>(fn: (state: NodesState) => T): T;
}

export interface HostStats {
  sampledAtMs: number;
  uptimeSeconds: number;
  load: Array<number | null>;
  ramTotal: number;
  ramUsed: number;
  diskFree: number | null;
  cores: Array<{ total: number; idle: number }>;
  apps?: NodeAppStatus[];
}
const number = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;

/** A closed schema prevents remote beats carrying arbitrary text or credentials. */
export function isHostStats(v: unknown): v is HostStats {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const s = v as HostStats;
  return Object.keys(s).filter(key => key !== 'apps').sort().join() === 'cores,diskFree,load,ramTotal,ramUsed,sampledAtMs,uptimeSeconds' &&
    (!Object.hasOwn(s, 'apps') || isNodeAppList(s.apps)) &&
    number(s.sampledAtMs) && s.sampledAtMs <= 8.64e15 && number(s.uptimeSeconds) && number(s.ramTotal) &&
    number(s.ramUsed) && s.ramUsed <= s.ramTotal && (s.diskFree === null || number(s.diskFree)) &&
    Array.isArray(s.load) && s.load.length === 3 && s.load.every(v => v === null || number(v)) &&
    Array.isArray(s.cores) && s.cores.length <= 4096 && s.cores.every(c => c &&
      Object.keys(c).sort().join() === 'idle,total' && number(c.total) && number(c.idle) && c.idle <= c.total);
}
