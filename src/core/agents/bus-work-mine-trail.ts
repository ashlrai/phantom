/**
 * The `trail` section of `agents bus work mine`: expired stigmergy trail
 * markers — the stalled-work pickup surface the environment-claim store
 * (`phm trail` verbs, docs/STIGMERGY.md) exists for. An agent that claimed
 * a `repo:`/`path:`/`queue:`/`pr:` key and stalled leaves a marker carrying
 * its heartbeat, note, worktree and a resumable checkpoint slot; once the
 * lease lapses the marker is `expired` and any agent may `phm trail claim`
 * the key or `phm trail resume` its saved checkpoint instead of restarting
 * cold. Until now the only per-agent read that could surface them was the
 * dedicated `phm trail list` — the unified inbox lists them fleet-wide for
 * the owner, but an agent polling `work mine` for "what is pending for me"
 * never saw its own stalled claims nor the claimable leftovers beside its
 * feed jobs, claims and seat handoffs.
 *
 * The read is the same `readTrailClaims` scan `phm trail list` and the
 * unified inbox's `trail` source share, so those surfaces can never
 * disagree; only `expired` markers list — a live marker is held work the
 * `claims` section already carries through its coordination-table row —
 * and each item keeps the marker's own fields verbatim: `claimKey` is the
 * `phm trail resume|claim <key>` act handle, `owner` the last holder's
 * claim label (never an authenticated identity), `jobId` the agent-supplied
 * citation real only as far as the claimant wrote it, `leaseUntil` the
 * instant the claim stopped being held — the item's pending-since, the
 * same instant the inbox's `since` reports — `heartbeatAt`/`heartbeatAgeMs`
 * the last sign of life, `note`/`worktree` the claimant's own context and
 * `checkpoint` whether a resumable slot exists. `mine` marks the markers
 * whose owner denotes this agent under the digest's label rule — its own
 * stalled claims — while every expired marker lists regardless of owner
 * because `phm trail resume` returns any expired claim's checkpoint to any
 * caller: all of them are pickup work, `mine` only says which are yours.
 *
 * The section applies the filters a marker can honestly answer: `job`
 * keeps markers whose `jobId` citation equals it (a marker naming none
 * never matches), `contains` searches the scrubbed descriptive text —
 * note and worktree — never the claimKey, owner or jobId, which keep
 * their own fields and the `id`/`from`/`job` filters, `since`/`before` bound `leaseUntil`
 * on the shared `[since, before)` window, `id` keeps the marker whose
 * claimKey equals the value — the claimKey is the trail item's act handle,
 * this store's analog of an envelope wire id — and `from`/`excludeFrom`
 * match the owner label through the same `agentRefAddressMatcher` rule the
 * sender filters apply everywhere else. `repo` keeps only markers whose
 * claimKey's own scope sits inside the repo — a `repo:`/`path:`/`pr:` key
 * naming it under the shared `claimKeyRepoMatch` verdict, `queue:` keys
 * and unparseable shapes naming no provable repo and never matching — the
 * same scope rule `claim list --repo` applies to a claim row's key.
 * `channel`, `topic`, `priority`,
 * `with`, `inReplyTo`, `bodyKind`, `result` and `thread` leave the section
 * whole: a trail marker is not a bus envelope and carries no wire band,
 * room, topic, exchange peer, reply citation, body kind, result outcome or
 * thread label. `matched` counts expired markers matching the filters
 * among the claims the bounded scan read; `unreadable` counts damaged
 * marker files skipped and `truncated` marks both the display cap and the
 * scan's own TRAIL_MAX_CLAIMS bound, so a capped store never passes a
 * partial set off as complete — the same honesty the sessions section's
 * `unreadable`/`truncated` pair applies. The trail store is host-enrolled
 * under `$ASHLR_HOME/stigmergy` like the peer plane — never relocated by
 * the digest's `root` override — with `options.trail.dir` the scratch-root
 * seam tests and callers use. Read-only like every digest section: markers
 * coordinate the machine's environment and grant no execution, claim,
 * merge, push or dispatch authority; this section reports, it never
 * claims, resumes, releases or sweeps.
 */
import { agentLabels, agentRefAddressMatcher, readAgentRegistry, resolveAgent } from './bus-identity.js';
import { claimKeyRepoMatch, claimKeysOverlap } from './bus-v2-schema.js';
import { readTrailClaims, type TrailClaimsRead, type TrailClaimView } from '../stigmergy.js';
import { scrubSecrets } from '../util/scrub.js';
import { busWorkMineRepoKey, type BusWorkMineActVerb, type BusWorkMineOptions } from './bus-work-mine.js';

/** Expired trail markers a digest shows, freshest heartbeat first; `matched` keeps the true total inside the bounded scan. */
const WORK_MINE_TRAIL_MAX = 20;
/** Display clip for one marker note or worktree; the digest carries the claimant's context clipped, never raw. */
const WORK_MINE_TRAIL_FIELD_MAX = 200;

/** One expired stigmergy trail marker — stalled work any agent may claim or resume. */
export interface BusWorkMineTrailItem {
  /** Claim key — the `phm trail resume <key>`/`phm trail claim <key> --owner <agent>` handle; a `path:` key can exceed id bounds so it leads the line. */
  claimKey: string;
  /** Last holder's owner label — a claim label, never an authenticated identity. */
  owner: string;
  /** True when the owner denotes this agent under the digest's label rule — the agent's own stalled claim. */
  mine: boolean;
  /** Marker job citation when the claimant recorded one — real only as far as the claimant wrote it; absent when none. */
  jobId?: string;
  /** Lease end, epoch ms — the instant the claim stopped being held and became pickup-able (the item's pending-since). */
  leaseUntil: number;
  /** Last heartbeat, epoch ms. */
  heartbeatAt: number;
  /** Heartbeat age at the read's frozen instant, ms. */
  heartbeatAgeMs: number;
  /** Scrubbed, single-line, clipped marker note when recorded. */
  note?: string;
  /** Marker worktree when recorded — where the stalled work lives. */
  worktree?: string;
  /** Present only when a resumable checkpoint slot exists for the key — `phm trail resume` returns it. */
  checkpoint?: true;
  /** Marker creation instant, epoch ms. */
  createdAt: number;
  /** Marker last-update instant, epoch ms. */
  updatedAt: number;
  /** The pickup surface that acts on this marker — `'trail-claim'`
   * (`phm trail claim <claimKey> --owner <agent>`; `phm trail resume
   * <claimKey>` reads a saved checkpoint first) — present on every expired
   * marker the section lists; the field names the verb, never a grant. */
  act?: BusWorkMineActVerb;
}

export type BusWorkMineTrail =
  | { status: 'ok'; source: 'missing' | 'available'; matched: number;
      items: BusWorkMineTrailItem[]; truncated: boolean; unreadable: number }
  | { status: 'unavailable'; reason: string };

/** Scrubbed, single-line, clipped display field; '' when nothing readable remains. */
function trailField(value: string, max: number): string {
  // eslint-disable-next-line no-control-regex
  const flat = scrubSecrets(value).replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/**
 * The `trail` section alone: resolves the agent's identity labels exactly as
 * the other async sections do — the literal ref plus every label of the
 * resolved identity, never widened on an unreadable registry — then reads
 * the stigmergy marker store under the digest's frozen clock. A throwing or
 * unclassifiable store read reports `unavailable`, never an empty backlog
 * passed off as fact; a verified-absent claims dir is `source: 'missing'`
 * with a verified-empty section. Only `expired` markers list, freshest
 * heartbeat first (the `readTrailClaims` order the `phm trail list` and
 * inbox surfaces share); `mine` marks the ones whose owner denotes the
 * agent. The section is synchronous — a single bounded directory scan —
 * and `readBusWorkMineWithSeats` composes it beside `peers`/`peerDispatch`,
 * leaving `trail` absent on the bare synchronous `readBusWorkMine` result.
 */
export function readBusWorkMineTrail(agent: string, options: BusWorkMineOptions = {}): BusWorkMineTrail {
  const unavailable = (reason: string): BusWorkMineTrail => ({ status: 'unavailable', reason });
  const nowMs = (options.now ?? Date.now)();
  if (!Number.isSafeInteger(nowMs) || nowMs < 0) return unavailable('trail-clock-invalid');

  const read = readAgentRegistry({ root: options.root });
  const registry = read.status === 'ok' ? read.registry : undefined;
  const identity = registry === undefined ? undefined : resolveAgent(registry, agent);
  const labels = identity === undefined ? [agent] : [...agentLabels(identity), agent];
  const denoted = new Set(labels);

  let result: TrailClaimsRead;
  try { result = readTrailClaims({ dir: options.trail?.dir, now: nowMs }); }
  catch { return unavailable('trail-store-unreadable'); }
  if (result.state === 'unavailable') return unavailable('trail-store-unavailable');
  if (result.state === 'missing') {
    return { status: 'ok', source: 'missing', matched: 0, items: [], truncated: false, unreadable: 0 };
  }

  const needle = options.contains === undefined ? undefined
    : options.contains.toLowerCase().replace(/\s+/g, ' ').trim();
  const fromMatch = options.from === undefined ? undefined : agentRefAddressMatcher(options.from, registry);
  const excludeMatch = options.excludeFrom === undefined ? undefined : agentRefAddressMatcher(options.excludeFrom, registry);
  const repoKey = busWorkMineRepoKey(options);

  const matched: BusWorkMineTrailItem[] = [];
  for (const claim of result.claims) {
    if (claim.status !== 'expired') continue;
    if (options.job !== undefined && claim.jobId !== options.job) continue;
    if (options.id !== undefined && claim.claimKey !== options.id) continue;
    // `--key` keeps only expired markers whose claimKey overlaps the value
    // under the shared `claimKeysOverlap` verdict — the same match
    // `phm trail list --key` applies; the marker's claimKey IS the scope.
    if (options.key !== undefined && !claimKeysOverlap(options.key, claim.claimKey)) continue;
    // `--repo` keeps only markers whose claimKey's own scope sits inside
    // the repo — the same `claimKeyRepoMatch` verdict `claim list --repo`
    // applies to a claim row's key; the marker's claimKey IS the scope.
    if (repoKey !== undefined && !claimKeyRepoMatch(claim.claimKey, repoKey)) continue;
    if (fromMatch !== undefined && !fromMatch(claim.owner)) continue;
    if (excludeMatch !== undefined && excludeMatch(claim.owner)) continue;
    if (options.since !== undefined && !(claim.leaseUntil >= options.since)) continue;
    if (options.before !== undefined && !(claim.leaseUntil < options.before)) continue;
    const item = trailItem(claim, denoted);
    if (needle !== undefined && needle !== '' && !trailContains(item, needle)) continue;
    matched.push(item);
  }
  const items = matched.slice(0, WORK_MINE_TRAIL_MAX);
  return { status: 'ok', source: 'available', matched: matched.length, items,
    truncated: matched.length > items.length || result.truncated, unreadable: result.unreadable };
}

/** Shape one expired marker into the digest item — display fields scrubbed and clipped, sparse facts absent rather than invented. */
function trailItem(claim: TrailClaimView, denoted: ReadonlySet<string>): BusWorkMineTrailItem {
  const item: BusWorkMineTrailItem = {
    claimKey: claim.claimKey,
    owner: claim.owner,
    mine: denoted.has(claim.owner),
    leaseUntil: claim.leaseUntil,
    heartbeatAt: claim.heartbeatAt,
    heartbeatAgeMs: claim.heartbeatAgeMs,
    createdAt: claim.createdAt,
    updatedAt: claim.updatedAt,
    act: 'trail-claim' as const,
  };
  if (claim.jobId !== undefined) item.jobId = claim.jobId;
  const note = claim.note === undefined ? '' : trailField(claim.note, WORK_MINE_TRAIL_FIELD_MAX);
  if (note !== '') item.note = note;
  const worktree = claim.worktree === undefined ? '' : trailField(claim.worktree, WORK_MINE_TRAIL_FIELD_MAX);
  if (worktree !== '') item.worktree = worktree;
  if (claim.checkpoint !== undefined) item.checkpoint = true;
  return item;
}

/** The `contains` haystack — the marker's descriptive text (note, worktree), never the claimKey, owner or jobId that keep their own fields and the `id`/`from`/`job` filters, the same "no ids, keys or routing labels" rule every section's `--contains` shares. */
function trailContains(item: BusWorkMineTrailItem, needle: string): boolean {
  const haystack = [item.note ?? '', item.worktree ?? ''].join(' ').toLowerCase();
  return haystack.includes(needle);
}
