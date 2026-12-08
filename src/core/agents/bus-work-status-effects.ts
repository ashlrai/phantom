/**
 * Post-accept effects every accepted v2 `work.status` runs, shared by the
 * local send verb (`updateWorkStatus` in bus-unified.ts) and the authenticated
 * peer post path (`sendPeerMessage` in agentnet/peer-bus.ts): the job's latest
 * status lands in the coordination `statuses` registry — the durable per-job
 * record that survives feed retention — and a terminal status fans out one
 * routing-only wake hint per distinct live claim holder on the job's keys.
 * Both effects are best-effort: a store fault reports unknown and never fails
 * the accepted post.
 */
import { createHash } from 'node:crypto';
import { coordinationRowBlocks, listCoordination, setWorkStatus } from './claim-store.js';
import { resolveAgent, type AgentRegistry } from './bus-identity.js';
import { enqueueBusWake } from '../fleet/bus-wake-queue.js';
import type { WorkJob } from './bus-v2-schema.js';

/** Feed statuses that end a job's claimable life; claim holders are told it ended, not just that it moved. */
export const WORK_TERMINAL_STATUSES: ReadonlySet<WorkJob['status']> = new Set(['done', 'failed', 'terminated']);

/** Bound one status's holder fan-out; the wake queue is a hint buffer, not a broadcast channel. */
const CLAIM_HOLDER_WAKE_MAX = 32;

/** Deterministic per (status envelope, holder) so a reposted status dedupes instead of re-waking.
 * 32 hex chars stay under the wake id's secret-scrub thresholds (a longer digest reads as key material).
 * Exported: the wakes read re-derives each `wh-…` hint's citing status receipt through the same hash. */
export function claimHolderWakeId(envelopeId: string, owner: string): string {
  return `wh-${createHash('sha256').update(`${envelopeId}\n${owner}`).digest('hex').slice(0, 32)}`;
}

/**
 * Who posted the accepted `work.status`, for the fan-out's self-skip and the
 * `from` label each wake hint records. `identityId` is the poster's registered
 * identity id when the sender label resolved — every claim owner label of that
 * identity is skipped as a holder. `label` is the poster's own routing label,
 * skipped verbatim only when no identity resolved (a peer callsign, or an
 * unreadable registry) — the same exact-label fallback `peerOwnsFeedJob`
 * applies, so an unprovable identity can only under-wake the poster's own
 * claims, never misdirect a hint. `from` is the status envelope's own `from`
 * label (`agent:<handle>` for a registered sender, the bare callsign for a
 * peer post).
 */
export interface WorkStatusPoster {
  identityId: string | null;
  label: string;
  from: string;
}

export interface WorkStatusEffectsOptions {
  /** Coordination store root — the bus root (`~/.ashlr/fleet`); default ashlrHome()/fleet. */
  root?: string;
  /** Parent of `bus/wake-queue.jsonl`; default ASHLR_RUNS_DIR or ~/.ashlr-runs. */
  runsRoot?: string;
  now?: () => number;
}

/**
 * Record one job's latest status in the shared coordination `statuses`
 * table — the durable per-job status rows `claimBoard` returns and
 * `agents bus status` counts beside live claims, the registry that survives
 * feed retention. Best-effort like the claim-holder fan-out: a store fault
 * reports null (unknown) and never fails the posted message. Call only for
 * a newly-posted envelope — a duplicate adds no cursor, so the feed's
 * newest status may already differ and must not be overwritten with a stale
 * value. Returns true when the row was written, false on a definitive
 * refusal (the store is full), null when the outcome is unknown.
 */
export function recordWorkStatusCoordination(input: {
  jobId: string; owner: string; provider: string; repo: string;
  claimKeys: readonly string[]; status: string;
}, options: WorkStatusEffectsOptions): boolean | null {
  try {
    const result = setWorkStatus({ root: options.root, jobId: input.jobId, owner: input.owner,
      provider: input.provider, repo: input.repo, claimKeys: [...input.claimKeys], status: input.status,
      updatedAt: (options.now ?? Date.now)() });
    if (result.status === 'acquired') return true;
    return result.status === 'unavailable' ? null : false;
  } catch { return null; }
}

/**
 * Post-accept fan-out for a terminal `work.status`: one routing-only wake hint
 * per distinct live claim owner whose keys overlap the job's declared claim
 * keys, so a worker holding `queue:`/`path:`/`repo:` scope learns the job ended
 * instead of waiting out its lease. Owners resolving to the status poster's own
 * identity are skipped — it posted the status itself — and labels of one
 * identity collapse to a single hint; a poster with no resolved identity skips
 * only its exact owner label. `holders` is the full distinct-holder count the
 * job's keys overlap, uncapped, so the result can tell a bounded fan-out from
 * a complete one; `woken` is hints present after the call (queued or already
 * recorded), never more than CLAIM_HOLDER_WAKE_MAX. An enqueue that fails is
 * best-effort and never fails the posted status. Null means the live claim set
 * could not be read: unknown holders are never reported as none. A null
 * `registry` — the poster's send could not read the identity registry — still
 * fans out, but every holder groups under its raw owner label since no
 * identity can be proven, the same unprovable-stays-distinct degradation the
 * peer feed-owner check applies.
 */
export function signalWorkClaimHolders(job: WorkJob, poster: WorkStatusPoster,
  registry: AgentRegistry | null, envelopeId: string,
  options: WorkStatusEffectsOptions): { woken: number; holders: number } | null {
  if (job.claimKeys.length === 0) return { woken: 0, holders: 0 };
  const listed = listCoordination(options.root, (options.now ?? Date.now)());
  // 'missing' is a verified-empty claim table: zero holders, not unknown.
  if (listed.source === 'unavailable') return null;
  const holders = new Set<string>();
  const byHolder = new Map<string, string>();
  for (const row of listed.claims) {
    if (!row.live || !job.claimKeys.some(key => coordinationRowBlocks(row, key))) continue;
    const identity = registry === null ? undefined : resolveAgent(registry, row.owner);
    const own = poster.identityId !== null
      ? identity?.id === poster.identityId
      : row.owner === poster.label;
    if (own) continue;
    const holder = identity?.id ?? `label:${row.owner}`;
    if (holders.has(holder)) continue;
    holders.add(holder);
    if (byHolder.size < CLAIM_HOLDER_WAKE_MAX) byHolder.set(holder, row.owner);
  }
  let recorded = 0;
  for (const owner of byHolder.values()) {
    try {
      // 'queued' and 'duplicate' both leave the hint present; only a throw means absent.
      enqueueBusWake({ kind: 'bus.send', id: claimHolderWakeId(envelopeId, owner), from: poster.from, to: owner },
        { root: options.runsRoot, now: options.now });
      recorded += 1;
    } catch { /* A hint that cannot be written never fails the posted status. */ }
  }
  return { woken: recorded, holders: holders.size };
}
