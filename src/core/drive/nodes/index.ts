import type { JobClaim, LeaderLease, NodeSession, QueueJobV1, QueueV1 } from './queue-v1.js';
import { validNodeTask, type EmbeddedNodeTask } from './task.js';
import { NODE_OFFLINE_MS, actionableClaim, fencedJobsForNode, jobBlockers, nodeCapacityView, nodeCanAcceptWork, openJobsForNode, planRoutes, routable, type RouteAssignment } from './router.js';
import { validCap, validId, validJobId, validSecretName, type NodeAuth, type NodesState, type NodesStore } from './state.js';
import { isLocalModelCap } from '../../local-runtime/omlx/models.js';
import { isVersionCap } from './phm-version.js';
import { profileAdmissionLookup } from './profiles.js';
import { isNodeCapacity, isHostStats, NODE_HEARTBEAT_MS, type NodeCapacitySample, type HostStats } from './state.js';
export { planRoutes } from './router.js';
export type { RouteAssignment } from './router.js';
export { LocalNodesStore } from './local-store.js';
export type { JobClaim, LeaderLease, NodeSession, QueueJobV1, QueueV1 } from './queue-v1.js';
export type { NodeRecord, NodesState, NodesStore } from './state.js';

export interface NodesOptions {
  nodeTtlMs?: number;
  leaderTtlMs?: number;
  claimTtlMs?: number;
  /** Authority clock, injectable for tests. Production uses one host clock. */
  now?: () => number;
}

/** What a node advertises when it joins. `owners` is its only visibility scope. */
export interface NodeProfile {
  owners: string[];
  caps?: string[];
  /** Zero holds admission; omitted retains legacy unbounded routing. */
  slots?: number;
  /** Local gh-login verdict the join already measured on this machine — a
   * status word, never a credential. Beats may refresh it; omitted stays
   * unreported until one does. */
  auth?: NodeAuth;
}

/** Self-reported on each heartbeat. `auth` is the node's own local login status, never a token. */
export interface NodeReport {
  capacity?: NodeCapacitySample;
  hostStats?: HostStats;
  usage?: number;
  slots?: number;
  auth?: NodeAuth;
}

export interface JobSpec {
  task?: EmbeddedNodeTask;
  owner: string;
  requires?: string[];
  pack?: string;
  secrets?: string[];
}

/** What a node may see of a job it is entitled to: references only, never values.
 * Embedded task text is included only in the successful pull response. */
export interface JobView {
  task?: EmbeddedNodeTask;
  id: string;
  owner: string;
  state: 'pending' | 'running' | 'completed';
  requires: string[];
  pack?: string;
  secrets: string[];
  producerWithdrawn?: true;
  /** Accepted completion's executor identity; no result body or fencing token. */
  completedBy?: string;
  /** Status views only: the node whose live session can still act on a running claim. Never sent to a runner. */
  claimedBy?: string;
  /** Status views only: witness-clock enqueue time; absent on jobs enqueued
   * before the field existed — their wait age stays unknown, never reported
   * as zero. Kept off pull's job payload, which feeds the runner's closed
   * request protocol. */
  enqueuedAt?: number;
  /** Status views only: this job's route assignment, inlined so a `--json`
   * consumer reads the routing verdict on the job itself instead of joining
   * `jobs[]` to `routes[]` by id. `nodeId` names the node the plan assigned —
   * null when no live node can take it — and `fix` carries the same
   * unroutable-job fix `routes[]` reports (absent on an assigned route).
   * Present only for jobs `planRoutes` routed this read: a completed job, an
   * ownerless legacy job or one outside the caller's scope has no assignment
   * and the field stays absent rather than claiming "unrouted". */
  route?: { nodeId: string | null; fix?: string };
}

/** Withdrawal result text; producerWithdrawn distinguishes it from a node result. */
export const WITHDRAWN_RESULT = 'withdrawn';
/** `complete` result bound in UTF-8 bytes. The CLI refuses an over-limit
 * `--result` as usage naming the flag before this store check can surface as
 * a masked operational failure. */
export const NODE_JOB_RESULT_LIMIT = 64 * 1024;
/** `withdrawn`: fenced terminal now (or earlier), safe to run elsewhere. `held`: a live claim still owns it. */
export interface WithdrawOutcome {
  state: 'withdrawn' | 'held' | 'completed' | 'absent';
  /** Accepted node result reference, only for `completed`. */
  result?: string;
  /** Node whose live claim still owns a `held` job — the same `claimedBy`
   * `jobOutcome` reports for a running claim. Present only for `held`. */
  claimedBy?: string;
  /** That claim's lease expiry (witness-clock ms): the moment `held` becomes
   * withdrawable, matching the `expiresAt` `heldClaims` and `leave`'s fenced
   * list carry. Present only for `held`. */
  expiresAt?: number;
}

/** Read-only per-job outcome inside one owner scope. `absent` covers both an
 * unknown id and a job owned by another scope, so the read never leaks across
 * owners. Fencing tokens and the claim record never leave the store. */
export interface JobOutcome {
  state: 'pending' | 'running' | 'completed' | 'absent';
  /** Accepted completion text; present only when `state` is `completed`. */
  result?: string;
  /** Executor node id of an accepted completion (the withdrawal marker's id
   * when `producerWithdrawn` is set). */
  completedBy?: string;
  /** Witness-clock completion time of an accepted completion. */
  completedAt?: number;
  /** Node whose live session can still act on a running claim. */
  claimedBy?: string;
  /** That claim's lease expiry (witness-clock ms) — the moment a `running`
   * read's claim stops being actionable and the job routes again. The same
   * pair `claimedBy`/`expiresAt` `withdraw`'s `held`, pull's `heldClaims` and
   * `leave`'s fenced list report, so an owner polling `result` reads "retry
   * after T" instead of a bare claimant that never says when it frees. */
  expiresAt?: number;
  producerWithdrawn?: true;
  /** Witness-clock enqueue time; absent on jobs enqueued before the field existed. */
  enqueuedAt?: number;
}

export interface NodeView {
  capacity?: NodeCapacitySample;
  nodeId: string;
  live: boolean;
  /** Unexpired session with a heartbeat that meets the router's freshness rule. */
  routingLive?: boolean;
  owners: string[];
  caps: string[];
  /** Self-reported permille load; null until a heartbeat reports one — never a fabricated 0. */
  usage: number | null;
  /** The effective admission bound: the join/rejoin `--slots` capped by the
   * latest accepted capacity sample and per-beat `--slots` — a measured hold
   * reports 0 here. Rejoin hints must not restore it; they read `slotsBound`. */
  slots?: number;
  /** The durable `--slots` bound the join or last rejoin advertised — the
   * profile state a rejoin restores, projected exactly like `nodeProfile`'s
   * `slots`. Join-time state only: measured beats and per-beat `--slots`
   * never write it, so a hold's zero cannot appear here and an unbounded
   * join leaves it absent. Present only when the record carries one. */
  slotsBound?: number;
  auth: NodeAuth;
  heartbeatAt: number;
  expiresAt: number;
  /** The session number `beat`, `pull`, `renew`, `release`, `complete` and
   * `leave` accept for this node — present only while the session is live
   * (`expiresAt` ahead of the read's clock), so an expired record never hands
   * out a dead session. A node whose join reply was lost (a restarted or
   * compacted agent) reads it here instead of round-tripping a `node-live` or
   * missing-`--session` error to recover it. */
  session?: number;
  /** Capability lanes the node advertises: every cap but the `phm-<version>`
   * build stamp — the same set `phm nodes` reports, so a community harness
   * (`aider`, `gemini`, ...) reads as a lane here too, never as `[]`. The
   * narrower model-lane subset the ready-bridge offloads is `nodeModelLaneCaps`. */
  lanes: string[];
  /** Aggregate counts across owner scopes, including assignments waiting to be pulled. */
  routerSlots?: { running: number; reserved: number; hostRunning: number; hostReserved: number };
  /** Routable jobs in the intersection of the node's owner scopes and the
   * caller's requested scopes that carry no cap, auth or decline fence — the
   * same `open` count `phm node beat` and an empty `pull` report, so status
   * answers "is work waiting for this node" without a separate plan or a
   * speculative pull. Eligibility, not a slot reservation and independent of
   * the node's own liveness: routing and free capacity still decide which
   * job a pull takes. Present only on a standalone registry — a pool
   * witness's jobs claim through the pool worker, not `phm node pull`, the
   * same rule beat's `open` follows — so the field stays absent there
   * rather than reading as an all-clear. */
  openJobs?: number;
  /** The fenced complement of `openJobs`: scoped routable jobs this node
   * cannot take because of a cap, auth or decline fence, with the same
   * breakdown an empty `pull` reports. Standalone registries only, the
   * same rule `openJobs` follows — absent on a pool witness and whenever
   * `openJobs` is. */
  fenced?: { jobs: number; caps: number; auth: number; declined: number; capsNeeded: string[]; capsLanePlan?: string[]; capsVersion?: string[] };
}

export interface Pulled {
  claim: JobClaim;
  job: JobView;
}

function names(values: string[] | undefined, ok: (v: unknown) => boolean, what: string): string[] {
  const out = [...new Set(values ?? [])].sort();
  if (out.length > 64 || !out.every(ok)) throw new Error(`Invalid drive ${what}`);
  return out;
}

function validSlots(value: number): boolean { return Number.isSafeInteger(value) && value >= 0 && value <= 64; }

function sameSession(a: NodeSession, b: NodeSession): boolean {
  return a.nodeId === b.nodeId && a.session === b.session;
}

function nextToken(state: NodesState): number {
  if (state.sequence === Number.MAX_SAFE_INTEGER) throw new Error('Drive fencing counter exhausted');
  return ++state.sequence;
}

/** The model-lane subset of an advertised cap list the ready-bridge can offload:
 * the `codex`/`claude` provider caps plus the oMLX local-model family. This is
 * narrower than `NodeView.lanes` — a node advertising only a community harness
 * (`aider`, `gemini`, ...) still reports those caps as lanes, but none map to a
 * remote-offloadable market lane, so the bridge's `lanes` stays this subset. */
export function nodeModelLaneCaps(caps: readonly string[]): string[] {
  return caps.filter(c => c === 'codex' || c === 'claude' || isLocalModelCap(c));
}

/** Registry, election and queue completion share one serialization boundary. */
export class DriveNodes implements QueueV1 {
  readonly version = 'queue.v1' as const;
  private readonly nodeTtl: number;
  private readonly leaderTtl: number;
  private readonly claimTtl: number;
  private readonly clock: () => number;

  constructor(private readonly store: NodesStore, options: NodesOptions = {}) {
    this.nodeTtl = options.nodeTtlMs ?? 30_000;
    this.leaderTtl = options.leaderTtlMs ?? 30_000;
    this.claimTtl = options.claimTtlMs ?? 30_000;
    this.clock = options.now ?? Date.now;
    for (const ttl of [this.nodeTtl, this.leaderTtl, this.claimTtl]) {
      if (!Number.isSafeInteger(ttl) || ttl <= 0) throw new Error('Invalid drive lease duration');
    }
  }

  private transaction<T>(fn: (state: NodesState, now: number) => T): T {
    return this.store.transaction(state => {
      const now = this.clock();
      if (!Number.isSafeInteger(now) || now < state.observedAt ||
          !Number.isSafeInteger(now + Math.max(this.nodeTtl, this.leaderTtl, this.claimTtl))) {
        throw new Error('Invalid or regressed drive authority clock');
      }
      state.observedAt = now;
      // Legacy producer fences predate producerWithdrawn. Result text alone is
      // also a valid worker result, so require the complete withdrawal signature.
      for (const job of state.jobs) {
        const claim = job.claim;
        if (job.producerWithdrawn === undefined && job.state === 'completed' && job.result === WITHDRAWN_RESULT &&
            claim?.nodeId === WITHDRAWN_RESULT && claim.jobId === job.id &&
            Number.isSafeInteger(claim.token) && claim.token > 0 && claim.token <= state.sequence &&
            claim.session === claim.token && claim.leaderToken === claim.token &&
            job.completedAt !== undefined && Number.isSafeInteger(job.completedAt) && job.completedAt >= 0 &&
            claim.expiresAt === job.completedAt && job.completedAt <= now) {
          job.producerWithdrawn = true;
        }
      }
      return structuredClone(fn(state, now));
    });
  }

  private liveNode(state: NodesState, session: NodeSession, now: number): boolean {
    return state.nodes.some(n => sameSession(n, session) && n.expiresAt > now);
  }

  private liveLeader(state: NodesState, now: number): LeaderLease | null {
    const leader = state.leader;
    return leader && leader.expiresAt > now && this.liveNode(state, leader, now) ? leader : null;
  }

  /** Leader authority for an action by `session`: the live lease, the recorded
   * lease revived when its own session is the one acting — a lapsed lease is
   * pending renewal, not a fence, until another session's election rotates the
   * token — or a fresh election. Beats land on the watch interval, which can
   * sit exactly on the lease TTL; without revival every pass would rotate the
   * token and fence every claim the leader ever issued. */
  private leaderFor(state: NodesState, now: number, session: NodeSession): LeaderLease {
    const live = this.liveLeader(state, now);
    if (live !== null) return live;
    const recorded = state.leader;
    if (recorded !== null && sameSession(recorded, session)) {
      recorded.expiresAt = Math.max(recorded.expiresAt, now + this.leaderTtl);
      return recorded;
    }
    const elected: LeaderLease = { ...session, token: nextToken(state), expiresAt: now + this.leaderTtl };
    state.leader = elected;
    return elected;
  }

  private checkedProfile(profile: NodeProfile | undefined): { owners: string[]; caps: string[]; slots?: number; slotsBound?: number; auth?: NodeAuth } | null | undefined {
    if (profile?.slots !== undefined && !validSlots(profile.slots)) throw new Error('Invalid drive slots (integer 0-64)');
    if (profile?.auth !== undefined && !['ok', 'missing', 'unknown'].includes(profile.auth)) throw new Error('Invalid drive auth');
    const extra = profile && { owners: names(profile.owners, validId, 'owner scope'), caps: names(profile.caps, validCap, 'capability'),
      ...(profile.slots === undefined ? {} : { slots: profile.slots, slotsBound: profile.slots }),
      ...(profile.auth === undefined ? {} : { auth: profile.auth }) };
    if (extra && extra.owners.length === 0) throw new Error('Invalid drive owner scope');
    return extra;
  }

  join(nodeId: string, profile?: NodeProfile): NodeSession | null {
    if (!validId(nodeId)) throw new Error('Invalid drive node ID');
    const extra = this.checkedProfile(profile);
    return this.transaction((state, now) => {
      const existing = state.nodes.find(n => n.nodeId === nodeId);
      if (existing && existing.expiresAt > now) return null;
      const node: NodesState['nodes'][number] = { nodeId, session: nextToken(state), heartbeatAt: now,
        expiresAt: now + this.nodeTtl, ...extra };
      state.nodes = state.nodes.filter(n => n.nodeId !== nodeId);
      state.nodes.push(node);
      return { nodeId, session: node.session };
    });
  }

  /** Rejoin an expired node under a caller-refreshed profile — the watch
   * keep-alive's session-expired recovery. The liveness check and the replace
   * share one transaction, so the three outcomes are exact: a live record
   * answers its current session (adopt, never replace — a newer join's profile
   * stands), an expired record is replaced exactly like `join`, and no record
   * answers null — a `leave`d node is never resurrected by a racing rejoin.
   * Returns the session number to beat with, or null when the node is gone. */
  rejoin(nodeId: string, profile: NodeProfile): number | null {
    if (!validId(nodeId)) throw new Error('Invalid drive node ID');
    const extra = this.checkedProfile(profile);
    if (!extra) throw new Error('Invalid drive owner scope');
    return this.transaction((state, now) => {
      const existing = state.nodes.find(n => n.nodeId === nodeId);
      if (!existing) return null;
      if (existing.expiresAt > now) return existing.session;
      const node: NodesState['nodes'][number] = { nodeId, session: nextToken(state), heartbeatAt: now,
        expiresAt: now + this.nodeTtl, ...extra };
      state.nodes = state.nodes.filter(n => n.nodeId !== nodeId);
      state.nodes.push(node);
      return node.session;
    });
  }

  /** Call each heartbeat interval. Renews this leader or automatically elects
   * this node after the old leader expires; a stale session must rejoin first.
   * The reply carries the session's new `expiresAt` so a beater that is not
   * running the watch loop can see the exact deadline its next beat must beat,
   * plus the node's just-applied admission state (`slots`, and the measured
   * `held` its latest capacity sample reported) so a keep-alive can say whether
   * the node is actually taking work instead of only that it is alive.
   */
  heartbeat(session: NodeSession, report?: NodeReport): { leader: LeaderLease | null; expiresAt: number;
    slots?: number; held?: NonNullable<NodeCapacitySample['held']> } | null {
    if (report?.capacity !== undefined && !isNodeCapacity(report.capacity)) throw new Error('Invalid node capacity sample');
    if (report?.hostStats !== undefined && !isHostStats(report.hostStats)) throw new Error('Invalid host stats');
    if (report?.usage !== undefined && !(Number.isSafeInteger(report.usage) && report.usage >= 0 && report.usage <= 1000)) {
      throw new Error('Invalid drive usage (integer permille 0-1000)');
    }
    if (report?.slots !== undefined && !validSlots(report.slots)) throw new Error('Invalid drive slots (integer 0-64)');
    return this.transaction((state, now) => {
      const node = state.nodes.find(n => sameSession(n, session));
      if (!node || node.expiresAt <= now) return null;
      // Resolve authority before extending node liveness, so expired authority never revives.
      const leader = this.leaderFor(state, now, session);
      node.heartbeatAt = now;
      node.expiresAt = Math.max(node.expiresAt, now + this.nodeTtl);
      if (report?.usage !== undefined) node.usage = report.usage;
      const capacity = report?.capacity;
      if (capacity === undefined) {
        if (report?.slots !== undefined) node.slots = report.slots;
      } else {
        const previousSample = node.capacity?.sampledAtMs;
        // A delayed or future-dated observation must not replace current host admission evidence.
        // A valid sample can still replace a future-dated sample stored by an older router.
        const accepted = capacity.sampledAtMs <= now &&
          (previousSample === undefined || previousSample > now || capacity.sampledAtMs >= previousSample);
        if (accepted) node.capacity = structuredClone(capacity);
        // An explicit --slots wins over an accepted sample's measured slots for
        // this beat, except a fresh measured hold, which still advertises zero
        // because measured incapacity outranks a manual bound. A rejected
        // sample must not replace a bound already in place (a delayed beat
        // cannot undo a newer hold); it fills --slots only when the node has
        // not advertised one. With no --slots on the beat, a measured sample
        // fills an unbounded node and caps a joined --slots bound — the bound
        // is a ceiling measurement never lifts. slotsBound is join/rejoin
        // profile state only: a beat's own --slots stays per-beat, so the
        // --slots 0 an unreportable hold sends cannot pin the node held.
        if (report?.slots !== undefined) {
          if (accepted) node.slots = capacity.held !== null ? 0 : report.slots;
          else if (node.slots === undefined) node.slots = report.slots;
        } else if (accepted) {
          node.slots = node.slotsBound === undefined ? capacity.slots
                                                   : Math.min(node.slotsBound, capacity.slots);
        }
      }
      if (report?.auth !== undefined) node.auth = report.auth;
      if (report?.hostStats !== undefined) node.hostStats = structuredClone(report.hostStats);
      if (sameSession(leader, session)) leader.expiresAt = Math.max(leader.expiresAt, now + this.leaderTtl);
      const held = node.capacity?.held;
      return { leader: state.leader, expiresAt: node.expiresAt,
        ...(node.slots === undefined ? {} : { slots: node.slots }),
        ...(held === null || held === undefined ? {} : { held }) };
    });
  }

  leave(session: NodeSession): boolean {
    return this.transaction(state => {
      const index = state.nodes.findIndex(n => sameSession(n, session));
      if (index < 0) return false;
      state.nodes.splice(index, 1);
      if (state.leader && sameSession(state.leader, session)) state.leader = null;
      return true;
    });
  }

  snapshot(): NodesState {
    return this.transaction(state => state);
  }

  enqueue(jobId: string, spec?: JobSpec): boolean {
    if (spec?.task !== undefined && (spec.pack !== 'codex-file' || !validNodeTask(spec.task))) throw new Error('Invalid embedded node task');
    if (!validJobId(jobId)) throw new Error('Invalid drive job ID');
    if (spec && !validId(spec.owner)) throw new Error('Invalid drive owner scope');
    if (spec?.pack !== undefined && !validId(spec.pack)) throw new Error('Invalid drive pack reference');
    const extra = spec && {
      owner: spec.owner, requires: names(spec.requires, validCap, 'capability'),
      ...(spec.pack === undefined ? {} : { pack: spec.pack }),
      secrets: names(spec.secrets, validSecretName, 'secret name (use the NAME, never the value)'),
      ...(spec.task === undefined ? {} : { task: structuredClone(spec.task) }),
    };
    return this.transaction((state, now) => {
      if (state.jobs.some(j => j.id === jobId)) return false;
      state.jobs.push({ id: jobId, state: 'pending', enqueuedAt: now, ...extra });
      return true;
    });
  }

  /** Deterministic routing preview over live nodes; pass `owner` — one scope
   * or the same comma-separated scope list join/status/list take — to scope it. */
  plan(owner?: string | readonly string[]): RouteAssignment[] {
    return this.transaction((state, now) => planRoutes(state, now, owner, profileAdmissionLookup()));
  }

  /** Pull-based dispatch. The node takes the next job the router assigned to it, inside one
   * transaction, so two nodes racing for a job get one claim and one null. A node never
   * matches a job outside its owner scopes. Uses the live leader's epoch (electing this
   * node when none is live), so a failover fences every older pull.
   */
  pull(worker: NodeSession): Pulled | null {
    return this.transaction((state, now) => {
      const node = state.nodes.find(n => sameSession(n, worker) && n.expiresAt > now);
      if (!node) return null;
      const mine = planRoutes(state, now, undefined, profileAdmissionLookup()).find(a => a.nodeId === node.nodeId);
      const job = mine && state.jobs.find(j => j.id === mine.jobId);
      if (!job || !routable(job, now)) return null;
      const leader = this.leaderFor(state, now, worker);
      const claim = { ...worker, jobId: job.id, token: nextToken(state), leaderToken: leader.token,
        expiresAt: now + this.claimTtl };
      job.executionHostId = node.capacity?.hostId;
      job.startedAt = now; delete job.completedAt;
      job.state = 'running';
      job.claim = claim;
      return { claim, job: { ...this.jobView(job), ...(job.task === undefined ? {} : { task: job.task }) } };
    });
  }

  /** Whether this exact session can still act right now. `pull` answers null for a
   * dead session and for an empty route alike; a caller that must tell them apart
   * asks here. */
  sessionLive(session: NodeSession): boolean {
    return this.transaction((state, now) => this.liveNode(state, session, now));
  }

  /** The last advertised join profile for a node id, live or expired; null when the
   * id never joined or its record was removed by leave. Read-only: session and
   * fencing tokens never leave the store through it. `auth` is the node's latest
   * reported login verdict — join's probe or a beat's --probe-auth/--auth — so a
   * watch's session-expired rejoin can carry it forward instead of resetting gh
   * routing to unreported until the next probing beat. */
  nodeProfile(nodeId: string): NodeProfile | null {
    if (!validId(nodeId)) return null;
    return this.transaction(state => {
      const node = state.nodes.find(n => n.nodeId === nodeId);
      if (!node) return null;
      // slotsBound is the join/rejoin --slots the profile advertised; the live
      // `slots` is the measured-capped effective bound and would restore a
      // sample's number as if the operator had chosen it.
      return { owners: [...(node.owners ?? [])], caps: [...(node.caps ?? [])],
        ...(node.slotsBound === undefined ? {} : { slots: node.slotsBound }),
        ...(node.auth === undefined ? {} : { auth: node.auth }) };
    });
  }

  private jobView(job: NonNullable<NodesState['jobs'][number]>): JobView {
    return { id: job.id, owner: job.owner!, state: job.state, requires: [...(job.requires ?? [])],
      ...(job.pack === undefined ? {} : { pack: job.pack }), secrets: [...(job.secrets ?? [])],
      ...(job.producerWithdrawn ? { producerWithdrawn: true as const } : {}),
      ...(job.state === 'completed' && job.claim ? { completedBy: job.claim.nodeId } : {}) };
  }

  /** The only read surface for a node or its operator: everything is filtered to the caller's
   * owner scopes, so jobs, packs, secret names and peer nodes of another owner never appear.
   * Session and fencing tokens are not exposed.
   */
  view(owners: string[]): { owners: string[]; nodes: NodeView[]; jobs: JobView[]; routes: RouteAssignment[];
    /** Trailing-24h completed-job latency per physical host id — the same
     * evidence planRoutes scores pool placement with (nodeCapacityView's
     * fold: startedAt→completedAt, producer withdrawals excluded,
     * executionHostId-attributed). `medianMs` stays null until a completed
     * job measures the host — unmeasured is never a fabricated 0 ms. A host
     * property, not a job's: it aggregates every owner's completions on that
     * host the same way `routerSlots.hostRunning` already aggregates their
     * claims. The ready bridge ranks row placement by it when present;
     * routers built before the field omit it and rank by free slots alone. */
    hostLatency: Record<string, { samples: number; medianMs: number | null; windowMs: number }>; asOf: number } {
    const scope = new Set(names(owners, validId, 'owner scope'));
    return this.transaction((state, now) => {
      const routes = planRoutes(state, now, undefined, profileAdmissionLookup());
      const scopedRecords = state.nodes.filter(n => n.owners?.some(o => scope.has(o)));
      // hostLatency names only hosts this view already shows as nodes —
      // another owner's host id and execution stats stay out of the scoped
      // read exactly like its jobs, packs and node records do. The latency
      // values themselves stay the host-level aggregate nodeCapacityView
      // computes (the same cross-owner counting routerSlots.hostRunning
      // already reports for a shared host).
      const scopedHosts = new Set(scopedRecords.map(n => isNodeCapacity(n.capacity) ? n.capacity.hostId : n.nodeId));
      const hostLatency = Object.fromEntries(nodeCapacityView(state, now)
        .filter(host => scopedHosts.has(host.hostId))
        .map(host => [host.hostId, host.latency]));
      const hosts = new Map(state.nodes.map(n => [n.nodeId, n.capacity?.hostId ?? n.nodeId]));
      const heartbeatAge = (node: NodesState['nodes'][number]) => node.heartbeatAt > 0 && node.heartbeatAt <= now
        ? now - node.heartbeatAt : Infinity;
      const bridgeCandidates = new Set(state.nodes.filter(node => node.capacity
        ? heartbeatAge(node) <= 2 * NODE_HEARTBEAT_MS : heartbeatAge(node) < NODE_OFFLINE_MS).map(node => node.nodeId));
      const countByNode = new Map<string, number>();
      const countByHost = new Map<string, number>();
      const reservedByNode = new Map<string, number>();
      const reservedByHost = new Map<string, number>();
      const increment = (counts: Map<string, number>, key: string) => counts.set(key, (counts.get(key) ?? 0) + 1);
      for (const job of state.jobs) {
        if (!actionableClaim(state, job, now)) continue;
        const nodeId = job.claim!.nodeId;
        increment(countByNode, nodeId);
        increment(countByHost, job.executionHostId ?? hosts.get(nodeId) ?? nodeId);
      }
      for (const route of routes) {
        if (route.nodeId === null || !bridgeCandidates.has(route.nodeId)) continue;
        increment(reservedByNode, route.nodeId);
        increment(reservedByHost, hosts.get(route.nodeId) ?? route.nodeId);
      }
      const scopedRoutes = routes.filter(a => scope.has(a.owner));
      // Inline each job's route verdict so a --json consumer reads it on the
      // job itself: routes[] stays the authoritative per-owner list, and this
      // map only joins it back onto the jobs it already covers — a job with no
      // assignment (completed, unroutable-this-read or out of scope) keeps the
      // field absent rather than reading as unrouted.
      const routeByJob = new Map(scopedRoutes.map(a => [a.jobId, a]));
      return {
        owners: [...scope], asOf: now, hostLatency,
        nodes: scopedRecords
          .map(n => {
            const host = hosts.get(n.nodeId)!;
            return { nodeId: n.nodeId, live: n.expiresAt > now, routingLive: nodeCanAcceptWork(n, now),
              owners: (n.owners ?? []).filter(o => scope.has(o)),
              caps: n.caps ?? [], lanes: (n.caps ?? []).filter(c => !isVersionCap(c)),
              heartbeatAt: n.heartbeatAt, expiresAt: n.expiresAt, usage: n.usage ?? null, auth: n.auth ?? 'unknown',
              // The live session only: an expired record's session is dead, and
              // naming it would read as a session beat/pull could still use.
              ...(n.expiresAt > now ? { session: n.session } : {}),
              ...(n.capacity ? { capacity: n.capacity } : {}),
              ...(n.slots === undefined ? {} : { slots: n.slots }),
              ...(n.slotsBound === undefined ? {} : { slotsBound: n.slotsBound }),
              routerSlots: { running: countByNode.get(n.nodeId) ?? 0, reserved: reservedByNode.get(n.nodeId) ?? 0,
                hostRunning: countByHost.get(host) ?? 0, hostReserved: reservedByHost.get(host) ?? 0 },
              // Standalone registries only: a pool witness's jobs claim through
              // the pool worker, not `phm node pull`, so the open count would
              // name work this node cannot take — the same rule beat's `open`
              // follows. The caller's scope bounds the count so a scoped read
              // never reports another owner scope's queue depth. The fenced
              // complement rides beside it so a scoped read can tell "queue
              // empty" from "work waits behind a fence this node does not
              // satisfy" — the same breakdown an empty pull reports.
              ...(state.pool === undefined ? { openJobs: openJobsForNode(state, n, scope),
                fenced: fencedJobsForNode(state, n, scope) } : {}) };
          })
          .sort((a, b) => (a.nodeId < b.nodeId ? -1 : 1)),
        jobs: state.jobs.filter(j => j.owner && scope.has(j.owner)).map(j => {
          const route = routeByJob.get(j.id);
          return { ...this.jobView(j),
            // enqueuedAt rides the status view only: pull's job payload feeds the
            // runner's closed request protocol, which a claimed job has no wait
            // age for anyway.
            ...(j.enqueuedAt === undefined ? {} : { enqueuedAt: j.enqueuedAt }),
            ...(actionableClaim(state, j, now) ? { claimedBy: j.claim!.nodeId } : {}),
            // route rides the status view only for the same reason: it is the
            // plan's verdict on this job, never part of the pull contract.
            ...(route === undefined ? {} : { route: { nodeId: route.nodeId,
              ...(route.fix === undefined ? {} : { fix: route.fix }) } }) };
        }),
        routes: scopedRoutes,
      };
    });
  }

  /** The leader lease a claim answers to: the live leader, or — while no other
   * session has taken the token — the recorded leader whose own session is
   * still live. A lapsed lease is pending renewal, not a fence; only a new
   * election's different token fences the claims it issued. */
  private claimAuthority(state: NodesState, now: number, leaderToken: number): LeaderLease | null {
    const live = this.liveLeader(state, now);
    if (live !== null) return live.token === leaderToken ? live : null;
    const recorded = state.leader;
    return recorded !== null && recorded.token === leaderToken && this.liveNode(state, recorded, now) ? recorded : null;
  }

  private currentClaim(state: NodesState, claim: JobClaim, now: number): boolean {
    const stored = state.jobs.find(j => j.id === claim.jobId && j.state === 'running')?.claim;
    return !!stored && this.claimAuthority(state, now, claim.leaderToken) !== null &&
      stored.token === claim.token && sameSession(stored, claim) &&
      stored.leaderToken === claim.leaderToken &&
      stored.expiresAt > now && this.liveNode(state, stored, now);
  }

  /** Leader-side assignment under the live lease. Applies the same execution
   * fences as `pull` — a declined session, missing caps or absent `gh` auth is
   * refused — and waits for a running job's lease to lapse, like `pull`.
   * Owner scope stays the leader's deliberate choice. */
  claim(leader: LeaderLease, worker: NodeSession, jobId: string): JobClaim | null {
    return this.transaction((state, now) => {
      const current = this.liveLeader(state, now);
      if (!current || current.token !== leader.token || !sameSession(current, leader) ||
          !this.liveNode(state, worker, now)) return null;
      const node = state.nodes.find(n => sameSession(n, worker))!;
      if (!nodeCanAcceptWork(node, now)) return null;
      const active = state.jobs.filter(j => j.claim !== undefined && sameSession(j.claim, worker) &&
        actionableClaim(state, j, now)).length;
      if (node.slots !== undefined && active >= node.slots) return null;
      if (state.pool && !nodeCapacityView(state, now).some(h => h.eligibleNodeIds.includes(node.nodeId) && (h.freeSlots ?? 0) > 0)) return null;
      const job = state.jobs.find(j => j.id === jobId);
      if (!job || !routable(job, now)) return null;
      if (jobBlockers(node, job).length > 0) return null;
      const claim = { ...worker, jobId, token: nextToken(state), leaderToken: current.token,
        expiresAt: now + this.claimTtl };
      job.executionHostId = node.capacity?.hostId;
      job.startedAt = now; delete job.completedAt;
      job.state = 'running';
      job.claim = claim;
      return claim;
    });
  }

  renewClaim(claim: JobClaim): JobClaim | null {
    return this.transaction((state, now) => {
      if (!this.currentClaim(state, claim, now)) return null;
      const stored = state.jobs.find(j => j.id === claim.jobId)!.claim!;
      stored.expiresAt = Math.max(stored.expiresAt, now + this.claimTtl);
      // A renewed claim is proof the holder is alive: carry its session —
      // and the leader lease when the holder is that leader — forward with
      // it, so `renew --watch` keeps a pulled job alive without a parallel
      // beat watch. Authority still dies with the session or a new
      // election's token; heartbeatAt stays the last real beat.
      const node = state.nodes.find(n => sameSession(n, stored));
      if (node !== undefined) node.expiresAt = Math.max(node.expiresAt, now + this.nodeTtl);
      const leader = state.leader;
      if (leader !== null && leader.token === stored.leaderToken && sameSession(leader, stored)) {
        leader.expiresAt = Math.max(leader.expiresAt, now + this.leaderTtl);
      }
      return stored;
    });
  }

  /** Return a held claim unrun: the job is pending again, the old token is dead (renew and complete
   * both refuse it) and the releasing session is not routed this job again only when `decline` is set (a permanent
   * inability). A transient refusal (capacity, stop) leaves the job retryable by this session. Same fencing
   * check as `complete`, so a stale or replaced holder cannot release a newer holder's claim.
   */
  release(claim: JobClaim, decline = false): boolean {
    return this.transaction((state, now) => {
      if (!this.currentClaim(state, claim, now)) return false;
      const job = state.jobs.find(j => j.id === claim.jobId)!;
      job.state = 'pending';
      delete job.claim;
      if (decline) job.declined = [...(job.declined ?? []).filter(s => s !== claim.session), claim.session].slice(-16);
      return true;
    });
  }

  complete(claim: JobClaim, result: string): boolean {
    if (typeof result !== 'string' || Buffer.byteLength(result) > NODE_JOB_RESULT_LIMIT) throw new Error('Invalid drive job result');
    return this.transaction((state, now) => {
      if (!this.currentClaim(state, claim, now)) return false;
      const job = state.jobs.find(j => j.id === claim.jobId)!;
      job.completedAt = now;
      job.state = 'completed';
      job.result = result;
      return true;
    });
  }

  /** Producer-side fence for a job in `owner`'s scope. A pending job, or one whose claim
   * lapsed, becomes terminal under a fresh fencing token, so neither a later pull nor the
   * old holder's renew/complete can succeed. A live claim is left alone (`held`). Idempotent.
   */
  withdraw(jobId: string, owner: string): WithdrawOutcome {
    if (!validId(jobId) || !validId(owner)) throw new Error('Invalid drive job ID');
    return this.transaction((state, now) => {
      const job = state.jobs.find(j => j.id === jobId && j.owner === owner);
      if (!job) return { state: 'absent' as const };
      if (job.state === 'completed') {
        return job.producerWithdrawn === true
          ? { state: 'withdrawn' as const } : { state: 'completed' as const, result: job.result ?? '' };
      }
      const stored = job.claim;
      // 'held' means the claim is still actionable — the same authority test
      // currentClaim applies to renew/complete/release. A lapsed leader lease
      // whose recorded session still lives is pending renewal, not a fence
      // (claimAuthority), so withdraw must not fence a claim those verbs
      // would still honor; fencing it would strand the holder's in-flight
      // work and lose its completion.
      if (job.state === 'running' && stored && stored.expiresAt > now && this.liveNode(state, stored, now) &&
          this.claimAuthority(state, now, stored.leaderToken) !== null) {
        // held names the claim it refused to fence: the node holding it and the
        // lease expiry that makes a later withdraw succeed, so the owner reads
        // "retry after T" instead of a bare held that never says when.
        return { state: 'held' as const, claimedBy: stored.nodeId, expiresAt: stored.expiresAt };
      }
      const token = nextToken(state);
      job.claim = { nodeId: WITHDRAWN_RESULT, session: token, jobId, token, leaderToken: token, expiresAt: now };
      job.state = 'completed';
      job.completedAt = now;
      job.result = WITHDRAWN_RESULT;
      job.producerWithdrawn = true;
      return { state: 'withdrawn' as const };
    });
  }

  /** Read-only counterpart of `withdraw` for the job's owner: the accepted
   * result text once completed, the live claim's node and lease expiry while
   * running, or the bare state otherwise. Same owner match as `withdraw`, so
   * a job in another scope answers `absent`. Never mutates state and never
   * exposes tokens. */
  jobOutcome(jobId: string, owner: string): JobOutcome & { asOf: number } {
    if (!validId(jobId) || !validId(owner)) throw new Error('Invalid drive job ID');
    return this.transaction((state, now) => {
      const job = state.jobs.find(j => j.id === jobId && j.owner === owner);
      if (!job) return { state: 'absent' as const, asOf: now };
      const enqueued = job.enqueuedAt === undefined ? {} : { enqueuedAt: job.enqueuedAt };
      if (job.state === 'completed') {
        return { state: 'completed' as const, asOf: now, ...enqueued, result: job.result ?? '',
          ...(job.claim ? { completedBy: job.claim.nodeId } : {}),
          ...(job.completedAt === undefined ? {} : { completedAt: job.completedAt }),
          ...(job.producerWithdrawn ? { producerWithdrawn: true as const } : {}) };
      }
      if (job.state === 'running') {
        return { state: 'running' as const, asOf: now, ...enqueued,
          ...(actionableClaim(state, job, now)
            ? { claimedBy: job.claim!.nodeId, expiresAt: job.claim!.expiresAt }
            : {}) };
      }
      return { state: 'pending' as const, asOf: now, ...enqueued };
    });
  }

  /** Running jobs `nodeId` still holds: a claim counts only while it passes
   * the same `currentClaim` fence `release`, `renewClaim` and `complete`
   * enforce — unexpired, the stored session and token, live leader authority
   * and a live node session. An expired or fenced lease is already-gone work
   * the router may re-dispatch, not held work a reader must account for. */
  heldJobs(nodeId: string): QueueJobV1[] {
    if (!validId(nodeId)) throw new Error('Invalid drive node ID');
    return this.transaction((state, now) => state.jobs.filter(job => {
      const claim = job.claim;
      return job.state === 'running' && claim !== undefined && claim.nodeId === nodeId &&
        this.currentClaim(state, claim, now);
    }));
  }
}
