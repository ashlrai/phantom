/**
 * drive.nodes registry state → self-improvement backlog items.
 *
 * `~/.ashlr/nodes/nodes.json` is the drive.nodes.v1 authority store
 * LocalNodesStore (src/core/drive/nodes/local-store.ts) serializes on
 * every transaction — join, rejoin, heartbeat, pull, claim, renew,
 * release, complete, withdraw, leave, enqueue and the read-only
 * snapshot/view/plan verbs `phm node` commands run through
 * DriveNodes (src/core/drive/nodes/index.ts). One JSON document holds
 * the node session registry (nodes[]: owners, caps, usage, slots,
 * auth verdicts, heartbeats, expiries), the leader lease, the pool
 * witness fields when configured, and jobs[] — every QueueJobV1 the
 * pool has ever admitted: id, owner scope, requires, pack, secret
 * NAMES, claim fencing record, state pending|running|completed,
 * result reference, producerWithdrawn marker and the witness-clock
 * enqueuedAt/startedAt/completedAt stamps.
 *
 * Two structural facts make this store self-improvement evidence
 * rather than ops detail:
 *
 *  - Job records are never removed. commands.ts states it twice —
 *    "Job ids are single-use — the record is never removed" and "The
 *    id is taken for good — job records are never removed, so a
 *    withdrawn or completed job keeps its id reserved too." Every
 *    enqueue, retry and completion appends to jobs[] forever, and
 *    every transaction rewrites the whole file. LocalNodesStore
 *    refuses a file over 16 MiB on read and refuses to write a state
 *    that would serialize past it ('Drive nodes state capacity
 *    exceeded'), so growth is monotonic toward a hard stop: the first
 *    transaction past the bound throws and every node-pool verb —
 *    heartbeat, pull, claim, complete — fails until an operator
 *    intervenes. Until now nothing measured the distance to that
 *    bound.
 *  - planRoutes (src/core/drive/nodes/router.ts) is the fleet's own
 *    routing verdict: for every routable job — pending, or running
 *    under a lapsed claim — it names the best live node or answers
 *    nodeId null with a fix sentence naming the fence (auth, caps,
 *    capacity, declined sessions, no eligible node). A job that
 *    stays unroutable is work the node pool accepted and can never
 *    execute; recurring unroutable jobs are starvation evidence the
 *    jobs.jsonl-centric feeds cannot see because node-pool traffic
 *    rides the pool protocol, not the fleet ledger.
 *
 * Until this feed the store's only readers were operator surfaces —
 * `phm node status|plan|pull`-family commands, node-fleet's registry
 * view, the pool worker's own transactions — each answering what the
 * registry says now, never whether it is growing toward its bound,
 * stranding jobs or failing to parse. nodeStateBacklogItems carries
 * the bounded state read into discoverBacklog like the sibling feeds.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. The file resolves as <ashlrHome>/nodes/nodes.json —
 *    $ASHLR_HOME when absolute, else ~/.ashlr, the same ashlrHome()
 *    resolution every store consumer uses — lstat'ed for size and
 *    shape first, then read once through readStableRegularFile under
 *    the writer's own 16 MiB bound with the nodes dir as anchor.
 *    Nothing is written and no process, lock or network is touched; a
 *    missing file, missing directory or lstat failure emits nothing
 *    (unknown stays unknown — this host may simply not be a pool
 *    member). An oversized file short-circuits to the capacity item
 *    without a parse attempt: LocalNodesStore itself refuses to read
 *    past the bound, so the state beyond it is unprovable here too.
 *  - The writer's contract judges validity, never a re-guess.
 *    JSON.parse plus parseState (state.ts) apply the exact
 *    drive.nodes.v1 validation every transaction runs — version,
 *    fencing sequence, node/session/lease shapes, job state enum,
 *    claim consistency and the completed-requires-result rule — so a
 *    file the store would reject lands in the corrupt item instead of
 *    being folded on partial fields. A torn mid-transaction read
 *    ('changed-during-read') is transient and stays quiet; every
 *    other read or validation failure means the store cannot serve
 *    state and emits the corrupt item.
 *  - Snapshot semantics, stated as such. This is a state document,
 *    not a journal: there is no window and no per-row history, so
 *    items assert present-tense conditions — "as of this read" —
 *    re-emitted while the condition holds. Counts are current-state
 *    facts quoted exactly; ages derive only from the recorded
 *    witness-clock stamps, and jobs enqueued before enqueuedAt
 *    existed report their wait as unknown, never zero.
 *  - Unroutable means the router's own verdict. planRoutes over the
 *    validated state names every routable job it cannot place
 *    (nodeId null); ownerless jobs are leader-side work the pull
 *    router never sees and never count. An item emits at
 *    NODE_STATE_UNROUTABLE_MIN_JOBS stranded jobs or one job whose
 *    recorded wait already exceeds NODE_STATE_STARVED_MS — a single
 *    fresh refusal is a node coming back, a days-old one is a job
 *    the pool cannot run.
 *  - Fleet machinery only. The registry describes this install's
 *    node pool and carries no repository column; the fix — store
 *    compaction or rotation, node caps/auth/capacity, job
 *    requires/owner scopes — lives in this repository's drive.nodes
 *    machinery or the ops-pinned node hosts, so items emit only when
 *    the backlog target's repository name is 'phantom', the same
 *    last-segment rule the sibling fleet-evidence sources apply.
 *  - Dedup is downstream. Item ids hash the condition kind only —
 *    never the tallies, sizes or timestamps — so a refresh re-derives
 *    the same id and appendUserBacklogItems adds only what is new; a
 *    registry that recovers simply stops re-asserting.
 *  - Every emitted prompt keeps the evidence framing: sizes, counts
 *    and ages are quoted only as recorded, job ids and fix sentences
 *    are scrubbed, flattened and capped before they are quoted, and
 *    the brief names the store, the writer, the router verdict and
 *    the usual no-change escape naming the ops-side causes (node
 *    hosts, provider auth, Security-pinned contrib/mac machinery).
 */
import { createHash } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { ashlrHome, CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { planRoutes, type RouteAssignment } from '../drive/nodes/router.js';
import { parseState, type NodesState } from '../drive/nodes/state.js';
import { readStableRegularFile } from '../util/stable-file-read.js';
import { scrubSecrets } from '../util/scrub.js';

/** Items one call may emit; the fold has three condition kinds. */
export const NODE_STATE_BACKLOG_MAX_ITEMS = 4;
const NODE_STATE_ITEM_HARD_MAX = 8;
/** LocalNodesStore's own bound: files over 16 MiB are refused on read
 * and states serializing past it are refused on write
 * ('Drive nodes state capacity exceeded') — local-store.ts. */
export const NODE_STATE_STORE_MAX_BYTES = 16 * 1024 * 1024;
/** Warn halfway to the bound: job records are never removed, so the
 * distance only shrinks. */
export const NODE_STATE_CAPACITY_WARN_BYTES = 8 * 1024 * 1024;
/** Stranded jobs before the unroutable cell emits. */
export const NODE_STATE_UNROUTABLE_MIN_JOBS = 3;
/** A job waiting unrouted this long is starvation, not a transient
 * refusal — one node rebooting explains hours, not days. */
export const NODE_STATE_STARVED_MS = 24 * 60 * 60 * 1000;
const MAX_TITLE_CHARS = 200;
const FIELD_MAX = 200;
const FLEET_REPO_NAME = 'phantom';
const DAY_MS = 24 * 60 * 60 * 1000;

export interface NodeStateItemsOptions {
  /** Target repository (owner/name or bare name); items emit only for the fleet's own. */
  repo: string;
  /** Registry file override (default: <ashlrHome>/nodes/nodes.json); tests only. */
  statePath?: string;
  /** Evaluation clock override (ms epoch); tests only. */
  now?: Date;
  /** Most items one call emits (default NODE_STATE_BACKLOG_MAX_ITEMS, hard-capped). */
  limit?: number;
}

const sha = (value: string): string => createHash('sha256').update(value).digest('hex').slice(0, 16);

/** Ledger-recorded text is unbounded; scrub secrets, flatten to one line and cap. */
function fieldText(value: string, max = FIELD_MAX): string {
  return scrubSecrets(value).replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, max);
}

/** The repository name both vocabularies record: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

function mib(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

function ageText(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms) || ms < 0) return 'unknown';
  if (ms < 60_000) return `${Math.max(1, Math.round(ms / 1000))}s`;
  if (ms < DAY_MS) return `${Math.round(ms / 3_600_000)}h`;
  return `${(ms / DAY_MS).toFixed(1)}d`;
}

const EVIDENCE = 'The evidence is nodes.json under the Phantom home\'s nodes dir (<ashlrHome>/nodes/nodes.json — $ASHLR_HOME when absolute, else ~/.ashlr): the drive.nodes.v1 authority document LocalNodesStore (src/core/drive/nodes/local-store.ts) rewrites atomically on every DriveNodes transaction (src/core/drive/nodes/index.ts), validated by parseState (src/core/drive/nodes/state.ts) and routed by planRoutes (src/core/drive/nodes/router.ts) — the same reads `phm node status`, `phm node plan` and the pool worker run. Job records are never removed (commands.ts: "the record is never removed"), so jobs[] grows monotonically toward the store\'s own 16 MiB read/write bound.';

const NO_CHANGE = 'If this host simply is not a pool member (the file appears only after `phm node` machinery runs here), the node pool was retired or migrated, the unroutable jobs were withdrawn, re-scoped or re-enqueued under a different owner/cap since the read, the stranded wait belongs to a job an operator knowingly parked, or the cause is ops-side state this repo does not own (node host availability, provider auth on the nodes, Security-pinned contrib/mac runner and dispatcher files) — report no-change and name the evidence.';

const OWNERSHIP = 'What this repository owns: the store contract and its 16 MiB bound (local-store.ts), the state schema and validation (state.ts), the routing verdict (router.ts planRoutes/jobBlockers), every verb that mutates the document (index.ts DriveNodes, commands.ts), and the compaction question itself — whether job records can ever be pruned or the state rotated without breaking fencing. What it does not own: the node hosts and their advertised caps/auth/heartbeats, provider credentials, and the Security-reviewed contrib/mac runner and dispatchd pins.';

interface UnroutableJob {
  assignment: RouteAssignment;
  waitAgeMs: number | null;
}

/** Jobs planRoutes could not place, joined back to their records for age context. */
function unroutableJobs(state: NodesState, nowMs: number): { jobs: UnroutableJob[]; routed: number } {
  const plan = planRoutes(state, nowMs);
  const unroutable = plan.filter(a => a.nodeId === null);
  const byId = new Map(state.jobs.map(j => [j.id, j]));
  const jobs = unroutable.map(assignment => {
    const stamp = byId.get(assignment.jobId)?.enqueuedAt ?? byId.get(assignment.jobId)?.startedAt;
    const waitAgeMs = typeof stamp === 'number' && Number.isFinite(stamp) ? nowMs - stamp : null;
    return { assignment, waitAgeMs };
  });
  return { jobs, routed: plan.length - unroutable.length };
}

function stateCounts(state: NodesState, nowMs: number): string {
  const pending = state.jobs.filter(j => j.state === 'pending').length;
  const running = state.jobs.filter(j => j.state === 'running').length;
  const completed = state.jobs.filter(j => j.state === 'completed').length;
  const live = state.nodes.filter(n => n.expiresAt > nowMs).length;
  return `${state.jobs.length} job record(s) — ${pending} pending, ${running} running, ${completed} completed — and ${state.nodes.length} node record(s), ${live} with an unexpired session`;
}

function capacityPrompt(sizeBytes: number, exceeded: boolean, state: NodesState | null, nowMs: number): string {
  const counts = state === null ? '' : ` The readable state holds ${stateCounts(state, nowMs)}.`;
  const records = state !== null
    ? ' Job records are never removed — every enqueue, retry and completion stays in jobs[] forever — so the document only grows.'
    : exceeded
      ? ' The file is past the bound so its contents are unprovable here — LocalNodesStore refuses the same read.'
      : ' Its contents could not be parsed on this read, so record counts are unproven — the file still only grows.';
  return `Phantom's drive.nodes registry (${EVIDENCE.split(' — ')[0]}) is ${mib(sizeBytes)} on disk${exceeded ? ', past' : ', at'} the store's own ${mib(NODE_STATE_STORE_MAX_BYTES)} bound.${counts}${records} Every DriveNodes transaction rewrites the whole file and refuses to write a state that would serialize past the bound ('Drive nodes state capacity exceeded'), and refuses to read a file already over it — the first transaction past the bound throws and every node-pool verb (heartbeat, pull, claim, renew, complete, leave) fails until an operator intervenes. Find the fix in this repository: whether completed job records can be compacted or the document rotated without breaking claim fencing and id uniqueness, or whether the pool needs a bounded job journal beside the live-state document. ${OWNERSHIP} ${NO_CHANGE}`;
}

function unroutablePrompt(jobs: UnroutableJob[], routed: number, state: NodesState, nowMs: number): string {
  const owners = [...new Set(jobs.map(u => u.assignment.owner).filter((o): o is string => typeof o === 'string' && o !== ''))]
    .map(fieldText).slice(0, 6);
  const starved = jobs.filter(u => u.waitAgeMs !== null && u.waitAgeMs > NODE_STATE_STARVED_MS).length;
  const oldest = jobs.reduce<number | null>((acc, u) => u.waitAgeMs !== null && (acc === null || u.waitAgeMs > acc) ? u.waitAgeMs : acc, null);
  const fixes = jobs.map(u => u.assignment.fix).filter((f): f is string => typeof f === 'string' && f !== '')
    .map(f => fieldText(f, 160)).slice(0, 3);
  const ids = jobs.map(u => fieldText(u.assignment.jobId, 80)).slice(0, 5);
  const unknownAge = jobs.filter(u => u.waitAgeMs === null).length;
  return `Phantom's node pool is stranding work: planRoutes over the live drive.nodes.v1 state (${EVIDENCE.split(' — ')[0]}) finds ${jobs.length} routable job(s) it cannot place — pending, or running under a lapsed claim — while ${routed} route normally. ${stateCounts(state, nowMs)}. Owner scope(s) affected: ${owners.length ? owners.join(', ') : 'unknown'}. Oldest recorded wait: ${ageText(oldest)}${starved > 0 ? `; ${starved} job(s) already past the ${Math.round(NODE_STATE_STARVED_MS / DAY_MS)}-day starvation bar` : ''}${unknownAge > 0 ? `; ${unknownAge} job(s) carry no usable timestamp (pre-enqueuedAt records — age unknown, never zero)` : ''}. Sample fix verdicts from the router itself: ${fixes.length ? fixes.map(f => `"${f}"`).join(' | ') : 'none recorded'}. Sample job ids: ${ids.join(', ')}. ${OWNERSHIP} ${NO_CHANGE}`;
}

function corruptPrompt(reason: string, sizeBytes: number | null): string {
  const size = sizeBytes === null ? '' : ` (${mib(sizeBytes)} on disk)`;
  return `Phantom's drive.nodes registry exists${size} but cannot be served as state: ${reason}. LocalNodesStore runs the same lstat/parseState checks on every transaction, so join, heartbeat, pull, claim, renew, release, complete, withdraw, leave and enqueue all throw until the file is repaired or removed — the node pool on this host is down. Find what wrote or truncated the document: a hand edit, a torn copy, a version skew between the writer and this checkout's parseState, or disk trouble; the file's own contract is src/core/drive/nodes/state.ts and its atomic rewrite is local-store.ts. ${OWNERSHIP} ${NO_CHANGE}`;
}

const CORRUPT_REASONS: Record<string, string> = {
  'unsafe-path': 'the read refused it on path safety (symlink or escaping ancestor)',
  'unsafe-file': 'it fails the store\'s file safety checks (not a plain owner-only regular file)',
  'per-file-byte-limit': 'it exceeds the read bound',
  'byte-limit': 'the read exceeded its byte budget',
  'io-error': 'the read failed at the filesystem level',
  'invalid-state': 'it parses as JSON but fails parseState\'s drive.nodes.v1 validation',
};

/**
 * Backlog items for the drive.nodes registry's capacity pressure,
 * unroutable-job starvation and unreadable-state conditions. Total:
 * another repository, a missing or unreadable store, a torn read or
 * any evaluation failure yields no items rather than throwing into
 * discovery.
 */
export async function nodeStateBacklogItems(opts: NodeStateItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const nowMs = (opts.now ?? new Date()).getTime();
    if (!Number.isFinite(nowMs)) return [];

    const file = opts.statePath ?? join(ashlrHome(), 'nodes', 'nodes.json');
    const dir = dirname(file);
    let stat: ReturnType<typeof lstatSync>;
    try { stat = lstatSync(file); } catch { return []; }
    const sizeBytes = stat.size;
    const plainFile = stat.isFile() && !stat.isSymbolicLink();

    const items: CloudBacklogItem[] = [];
    const push = (item: CloudBacklogItem) => { if (items.length < NODE_STATE_ITEM_HARD_MAX) items.push(item); };

    // Capacity is measurable from the stat alone — the store's bound is
    // the writer's own contract, so an oversized file needs no parse.
    const capacityItem = (state: NodesState | null, priority: 1 | 2, exceeded: boolean): CloudBacklogItem => ({
      id: `nodestate-capacity-${sha('nodestate:capacity')}`,
      title: exceeded
        ? `Node registry is ${mib(sizeBytes)} — past the store's ${mib(NODE_STATE_STORE_MAX_BYTES)} bound`.slice(0, MAX_TITLE_CHARS)
        : `Node registry is ${mib(sizeBytes)} — halfway to the store's ${mib(NODE_STATE_STORE_MAX_BYTES)} bound`.slice(0, MAX_TITLE_CHARS),
      prompt: capacityPrompt(sizeBytes, exceeded, state, nowMs),
      area: 'node-state',
      priority,
      ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
    });

    let state: NodesState | null = null;
    let corruptReason: string | null = null;
    if (!plainFile) {
      corruptReason = 'unsafe-file';
    } else if (sizeBytes > NODE_STATE_STORE_MAX_BYTES) {
      push(capacityItem(null, 1, true));
    } else {
      const read = readStableRegularFile(file, {
        anchorPath: dir, maxFileBytes: NODE_STATE_STORE_MAX_BYTES, remainingBytes: NODE_STATE_STORE_MAX_BYTES,
      });
      if (!read.ok) {
        if (read.reason !== 'changed-during-read') corruptReason = read.reason;
      } else {
        try {
          state = parseState(JSON.parse(read.text));
        } catch {
          corruptReason = 'invalid-state';
        }
      }
    }

    if (corruptReason !== null) {
      push({
        id: `nodestate-corrupt-${sha('nodestate:corrupt')}`,
        title: 'Node registry state cannot be served — every pool transaction throws'.slice(0, MAX_TITLE_CHARS),
        prompt: corruptPrompt(CORRUPT_REASONS[corruptReason] ?? corruptReason, plainFile ? sizeBytes : null),
        area: 'node-state',
        priority: 1,
        ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
      });
      // Size pressure is stat-known evidence independent of parseability —
      // a broken file near the bound is more urgent to repair, not less.
      if (plainFile && sizeBytes >= NODE_STATE_CAPACITY_WARN_BYTES) push(capacityItem(null, 2, false));
    } else if (state !== null) {
      if (sizeBytes >= NODE_STATE_CAPACITY_WARN_BYTES) push(capacityItem(state, 2, false));
      const { jobs: stranded, routed } = unroutableJobs(state, nowMs);
      const starved = stranded.filter(u => u.waitAgeMs !== null && u.waitAgeMs > NODE_STATE_STARVED_MS).length;
      if (stranded.length >= NODE_STATE_UNROUTABLE_MIN_JOBS || starved >= 1) {
        push({
          id: `nodestate-unroutable-${sha('nodestate:unroutable')}`,
          title: `${stranded.length} node-pool job(s) have no eligible node — the pool cannot run them`.slice(0, MAX_TITLE_CHARS),
          prompt: unroutablePrompt(stranded, routed, state, nowMs),
          area: 'node-state',
          priority: 2,
          ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
        });
      }
    }

    const limit = Math.max(1, Math.min(opts.limit ?? NODE_STATE_BACKLOG_MAX_ITEMS, NODE_STATE_ITEM_HARD_MAX));
    return items.slice(0, limit);
  } catch {
    return [];
  }
}
