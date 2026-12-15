/**
 * core/fleet/nodes-plan.ts: a read-only plan for spreading queued jobs over
 * the computers in the pool. Backs `phm nodes plan [--json]` and the badge on
 * the desktop fleet map.
 *
 * It only reads: the node view (nodes-view.ts: tailnet, registry, this
 * computer's sample) and the launch-order queue (queue/order.ts). It never
 * launches, moves, kills or reserves anything. A fact that cannot be read
 * stays "unknown"; an offline computer is suggested 0 slots, and one whose
 * state is unconfirmed (for example a live heartbeat with reachability the
 * tailnet cannot vouch for) is suggested "unknown" — never slots the plan's
 * own assignment rule would refuse. Queued jobs no computer can take are
 * counted in `unassigned` and grouped by lane and reason in
 * `unassigned_reasons` with the plain reason, so a starving lane is visible
 * instead of a bare count — and `jobs` always describes exactly the rows
 * `why` explains, even when one lane's rows starve for different reasons.
 *
 * Assignments mirror the claim bridge's refusals the queue-order view can
 * see, exactly like `phm nodes offload`: a host-bound row never leaves this
 * computer, a code-writing row needs the `<cap>-worktree` pack that is not
 * shipped, and a read-only row needs the node to advertise its
 * `pack:<cap>-file` cap. Spec-level constraints (`needs`, `data_class`,
 * `exclusive`) are not in the queue-order view; the bridge enforces them at
 * claim time. A ready row whose job already executes on a computer — a live
 * claim in the node view — is placed work, not queued supply: it is neither
 * assigned again nor counted unassigned, and the plan says how many it left
 * out.
 */
import { remoteLaneCap } from './unfed-market.js';
import { NODE_BRIDGE_HOST_BOUND, NODE_BRIDGE_WORKTREE_PACK_ENABLED, remotePackFor } from '../drive/nodes/ready-bridge.js';
import { capServesLane, chooseNodeForLane, readNodesView, type NodeRow, type NodesView, type NodesViewDeps } from './nodes-view.js';
import { UNKNOWN } from './runtime-identity.js';
import type { QueueOrderJob, QueueOrderV1 } from '../queue/order-types.js';

type Unknown = typeof UNKNOWN;
export const NODES_PLAN_SCHEMA = 'phantom.nodes-plan.v1';
export const TAILSCALE_MISSING_WORDS = 'Tailscale is not installed here.';
/** Only the first jobs in launch order are planned; the rest wait for a later look. */
export const PLAN_JOB_LIMIT = 50;

interface PlanNode {
  name: string;
  online: boolean | Unknown;
  free_mem_pct: number | Unknown;
  load: number | Unknown;
  lanes: string[] | Unknown;
  /** How many more jobs this computer could take now; 0 when offline or held; "unknown" when not measured or its state is unconfirmed. */
  suggested_slots: number | Unknown;
  /** Plain words. */
  why: string;
}
interface PlanAssignment { job: string; node: string; lane?: string; why: string }
/** Queued jobs that waited because no computer could take their lane, grouped by lane and reason. */
interface PlanUnassigned { lane: string; jobs: number; why: string }
export interface NodesPlan {
  schema: typeof NODES_PLAN_SCHEMA;
  readOnly: true;
  as_of: string;
  nodes: PlanNode[];
  assignable: PlanAssignment[];
  /** Queued jobs looked at that no computer can take now. */
  unassigned: number | Unknown;
  /** The same waiting jobs grouped by lane and reason, each with the plain reason none fit. */
  unassigned_reasons: PlanUnassigned[];
  /** Gaps in the evidence, in plain words. */
  reasons: string[];
}

/** The clause nodes-view appends when a live node's slot count is unmeasured
 * ("Phantom running; free slots unknown"). `why` must not repeat it: the plan
 * row read "…; free slots unknown; free slots unknown" on every joined computer
 * that had not reported slots yet. */
const FREE_SLOTS_UNKNOWN = 'free slots unknown';
function unknownSlotsWhy(state: string): string {
  return state.endsWith(FREE_SLOTS_UNKNOWN) ? state : `${state}; ${FREE_SLOTS_UNKNOWN}`;
}

export function planNode(node: NodeRow): PlanNode {
  const down = node.reachable === false || node.stateCode === 'offline';
  // An unconfirmed state (stateCode 'unknown': e.g. a live registry heartbeat
  // whose reachability the tailnet cannot vouch for) cannot promise slots —
  // chooseNodeForLane would refuse the node, so the plan must not advertise
  // capacity it can never assign.
  const stopped = node.stateCode === 'not-running' || (!node.health && node.phantom === 'not-running');
  const slots: number | Unknown = down || stopped || node.stateCode === 'held' ? 0
    : node.stateCode === 'unknown' ? UNKNOWN : node.freeSlots;
  const why = down ? `${node.state}; no jobs suggested`
    : slots === UNKNOWN ? unknownSlotsWhy(node.state)
      : slots === 0 ? node.state
        : `${node.state}; room for ${slots} more ${slots === 1 ? 'job' : 'jobs'}`;
  return { name: node.name, online: node.reachable, free_mem_pct: node.freeMemoryPercent, load: node.load, lanes: node.lanes, suggested_slots: slots, why };
}

/** Plain words for why no computer could take a job for `lane` at this point in the plan.
 * `match` is the name the placement matched on — a node cap for a lane the
 * bridge can send remote, the lane itself for a host-bound one — and `selfOnly`
 * marks lanes no remote computer can ever take. `packCap`, when set, is the
 * `pack:<name>` cap a row needs on every remote computer (this computer runs
 * the row without one): a computer serving the lane without it cannot take
 * this job, so the honest gap is the pack, not the lane. */
function noReadyNodeWhy(pool: NodesView, lane: string, match: string, selfOnly: boolean, packCap: string | null = null): string {
  const servesLane = (node: NodeRow) => node.lanes !== UNKNOWN && node.lanes.some(cap => capServesLane(cap, match));
  const laneAdvertisers = pool.nodes.filter(node => (!selfOnly || node.isSelf) && servesLane(node));
  const advertisers = packCap === null ? laneAdvertisers
    : laneAdvertisers.filter(node => node.isSelf || node.lanes!.includes(packCap));
  // Computers on the tailnet that never joined this pool cannot take work
  // today, but joining is the step that could add capacity for a remote lane:
  // joinCommand is set only for an unjoined computer while this computer has
  // a pool to enroll it in, so its presence already proves the enrollment
  // path exists. Only confirmed-online computers count — an unreachable or
  // unconfirmed one cannot take work either — and selfOnly lanes never leave
  // this host, so they skip the note. Every unjoined row carries the same
  // enrollment command, so the first one's is the one to print.
  const joinable = selfOnly ? [] : pool.nodes.filter(node => node.joinCommand !== null && node.reachable === true);
  const joinCommand = joinable[0]?.joinCommand ?? null;
  const joinNote = joinCommand === null ? '' :
    `; ${joinable.length} online ${joinable.length === 1 ? 'computer is' : 'computers are'} not joined — on ${joinable.length === 1 ? 'it' : 'each'}, run: ${joinCommand}`;
  if (advertisers.length === 0) {
    // Lane computers exist but none can run this row's pack, and this computer
    // does not serve the lane either: name the pack gap, not "no computer".
    if (packCap !== null && laneAdvertisers.length > 0)
      return `computers that can run ${lane} do not advertise ${packCap}${joinNote}`;
    return `${selfOnly ? `the ${lane} lane cannot run on another computer` : `no computer can run ${lane} jobs`}${joinNote}`;
  }
  const states = new Map<string, number>();
  for (const node of advertisers) {
    // A node the live view calls ready can still be full in this plan: earlier
    // assignments spent its suggested slots.
    const state = node.stateCode === 'ready' && node.freeSlots === 0 ? 'no free slots left in this plan' : node.state;
    states.set(state, (states.get(state) ?? 0) + 1);
  }
  return `${selfOnly ? `only this computer can run ${lane}` : `computers that can run ${lane}`}: ${[...states].map(([state, count]) => (count === 1 ? state : `${count} × ${state}`)).join('; ')}${joinNote}`;
}

/** Plain words for a queued job only this computer can ever run — a
 * host-bound row or a code-writing row while the worktree pack is inert.
 * The lane may have remote capacity; this row cannot use it, so the blocker
 * is this computer's own readiness for the lane. */
function boundJobWhy(pool: NodesView, lane: string, match: string, kind: 'host-bound' | 'code-writing', packName: string | null = null): string {
  const lead = kind === 'host-bound' ? 'this job is bound to this computer'
    : `the ${lane} lane cannot run code-writing jobs on another computer — the ${packName ?? 'worktree'} pack is not shipped yet`;
  const self = pool.nodes.find(n => n.isSelf);
  if (self === undefined) return `${lead}; this computer is not in the node view`;
  if (self.lanes === UNKNOWN) return `${lead}; this computer's lanes are unknown`;
  if (!self.lanes.some(cap => capServesLane(cap, match))) return `${lead}; this computer does not advertise ${match}`;
  if (self.stateCode === 'ready' && self.freeSlots === 0) return `${lead}; no free slots left in this plan`;
  return `${lead}; ${self.state}`;
}

/** Pure: greedy launch-order assignment over the slots the plan suggests. */
export function buildNodesPlan(view: NodesView, queue: QueueOrderV1 | null, extraReasons: string[] = []): NodesPlan {
  const nodes = view.nodes.map(planNode);
  const reasons = [...extraReasons];
  const remaining = new Map(nodes.map(n => [n.name, n.suggested_slots] as const));
  const assignable: PlanAssignment[] = [];
  const starved = new Map<string, PlanUnassigned>();
  let unassigned: number | Unknown = UNKNOWN;
  if (!queue) reasons.push('queue unreadable; job assignments unknown');
  else {
    unassigned = 0;
    const jobs: QueueOrderJob[] = queue.jobs.slice(0, PLAN_JOB_LIMIT);
    if (queue.jobs.length > PLAN_JOB_LIMIT) reasons.push(`only the first ${PLAN_JOB_LIMIT} of ${queue.jobs.length} queued jobs were planned`);
    // jobsRunning holds node job ids, which are not ready-row ids: the claim
    // bridge runs a ready row as `ready:<job>:<attempt>` (routerJobId in
    // drive/nodes/ready-bridge.ts), so both the router id and the embedded
    // ready id count as running — the same set planOffload builds. A row
    // whose job already executes on a computer is placed work: replanning it
    // would suggest a second computer take work that is already running.
    const running = new Set(view.nodes.flatMap(n => (n.jobsRunning === UNKNOWN ? [] : n.jobsRunning.flatMap(id => {
      const embedded = /^ready:(.+):\d+$/.exec(id)?.[1];
      return embedded === undefined ? [id] : [id, embedded];
    }))));
    let alreadyRunning = 0;
    for (const job of jobs) {
      if (running.has(job.id)) { alreadyRunning++; continue; }
      // job.lane is a market lane; a computer advertises provider caps. The
      // claim bridge resolves the lane to the cap a remote node needs
      // (remoteLaneCap): codex-* lanes need `codex`, claude-* need `claude`,
      // and lanes that only run on this host or on an API key never leave it —
      // those match this computer's own caps only.
      const remoteCap = remoteLaneCap(job.lane);
      const selfOnly = remoteCap === null;
      const match = remoteCap ?? job.lane;
      // The claim bridge's refusals the queue-order view can see, mirrored
      // from planOffload: a host-bound row never leaves this computer, a
      // code-writing row needs the <cap>-worktree pack that is not shipped,
      // and a read-only row needs the node to advertise its pack:<cap>-file
      // cap. Spec-level constraints are not in the queue-order view; the
      // bridge enforces them at claim time.
      const hostBound = !selfOnly && NODE_BRIDGE_HOST_BOUND.some(p => job.id.startsWith(p));
      const pack = selfOnly || hostBound ? null : remotePackFor(job.id, remoteCap);
      const packInert = pack?.writes === true && !NODE_BRIDGE_WORKTREE_PACK_ENABLED;
      const remoteOk = !selfOnly && !hostBound && !packInert;
      // A remote-ok row is read-only while the worktree pack is inert, so the
      // bridge requires its pack:<cap>-file cap on the node; this computer
      // runs the row without one. When the worktree pack ships, the same
      // expression asks for pack:<cap>-worktree instead.
      const packCap = remoteOk && pack !== null ? `pack:${pack.pack}` : null;
      const localOnly = !remoteOk;
      const all: NodesView = { ...view, nodes: view.nodes.map(n => ({ ...n, freeSlots: remaining.get(n.name) ?? UNKNOWN })) };
      // Remote candidates for a row that needs a pack must advertise it.
      const pool: NodesView = packCap === null ? all
        : { ...all, nodes: all.nodes.filter(n => n.isSelf || (n.lanes !== UNKNOWN && n.lanes.includes(packCap))) };
      // Same rule as `phm nodes --can-take`, but over the slots this plan still has left.
      const placement = chooseNodeForLane(pool, match, { localOnly });
      if (!placement.node) {
        unassigned += 1;
        const why = selfOnly ? noReadyNodeWhy(all, job.lane, match, true)
          : hostBound || packInert ? boundJobWhy(all, job.lane, match, hostBound ? 'host-bound' : 'code-writing', pack?.pack ?? null)
            : noReadyNodeWhy(all, job.lane, match, false, packCap);
        // Rows on one lane can starve for different reasons — a host-bound
        // row only this computer can ever run, a code-writing row the inert
        // worktree pack fences, a read-only row no computer advertises the
        // pack for — so the entry groups by the (lane, reason) pair, never
        // the lane alone: `jobs` must count exactly the rows `why` explains.
        const key = JSON.stringify([job.lane, why]);
        const entry = starved.get(key) ?? { lane: job.lane, jobs: 0, why };
        entry.jobs += 1;
        starved.set(key, entry);
        continue;
      }
      const left = remaining.get(placement.node);
      if (typeof left === 'number') remaining.set(placement.node, left - 1);
      assignable.push({ job: job.id, node: placement.node, lane: job.lane, why: `${job.lane} lane: ${placement.explanation}` });
    }
    if (alreadyRunning > 0) reasons.push(`${alreadyRunning} ${alreadyRunning === 1 ? 'job is' : 'jobs are'} already running on a computer and ${alreadyRunning === 1 ? 'is' : 'are'} not replanned`);
  }
  return { schema: NODES_PLAN_SCHEMA, readOnly: true, as_of: view.asOf, nodes, assignable, unassigned, unassigned_reasons: [...starved.values()], reasons };
}

interface NodesPlanDeps { view: NodesViewDeps; readQueue(): Promise<QueueOrderV1> }

/** Read every source through its seam and plan; never throws. */
export async function readNodesPlan(deps: NodesPlanDeps): Promise<NodesPlan> {
  let missing = false;
  const exec = deps.view.peers.exec;
  const view = readNodesView({ ...deps.view, peers: { ...deps.view.peers, exec: (cmd, args) => {
    try { return exec(cmd, args); } catch (error) {
      if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT' || /ENOENT/.test(String((error as Error | null)?.message))) missing = true;
      throw error;
    }
  } } });
  const reasons = missing ? [TAILSCALE_MISSING_WORDS, ...view.reasons.filter(r => !r.startsWith('tailscale unavailable'))] : view.reasons;
  const queue = await deps.readQueue().catch(() => null);
  return buildNodesPlan(view, queue, reasons);
}
