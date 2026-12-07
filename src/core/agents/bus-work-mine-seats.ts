/**
 * The async sections of `agents bus work mine`. `seats` — the bot-seat
 * handoff work the agent still holds, read through the same
 * `planSeatHandoffs` projection `phm bots handoffs` and the unified
 * inbox's seats source serve, so the digest, that verb and
 * `phm comms inbox --source seats` can never disagree.
 * Only seats the agent denotes — its resolved identity's labels or the
 * literal seat/participant ref — that are eligible and still carry pending
 * (not yet journaled) handoff records list; an ineligible seat's held work
 * is not a handoff candidate and a journaled record is already applied.
 * Seat handoffs are agent work, never owner-blocking, and claims coordinate
 * scope only — this section reports, it never releases or applies.
 * `forum` — the agent's pending fleet-forum posts — is read by
 * `bus-work-mine-forum.ts` through the same `pendingForumPosts` cut the
 * unified inbox's forum source and `phm forum commitments` serve.
 * `peers` — the peer mail the agent's enrolled callsigns are admitted —
 * and `peerDispatch` — the peer work results those callsigns still owe —
 * are read by `bus-work-mine-peers.ts`/`bus-work-mine-peer-dispatch.ts`
 * through the same peer-plane resolutions `phm agentnet peers read`,
 * `agents bus status`'s peer probes and the unified inbox's peer
 * sources share. `trail` — the expired stigmergy trail markers any agent
 * may claim or resume — is read by `bus-work-mine-trail.ts` through the
 * same `readTrailClaims` scan `phm trail list` and the unified inbox's
 * trail source serve.
 *
 * These sections are async where the rest of the digest is synchronous:
 * the seat plan reads quota evidence (which can consult a custody
 * subprocess) and the coordination table, and the forum section reads the
 * forum store file, so `readBusWorkMineWithSeats` composes the synchronous
 * `readBusWorkMine` sections with these reads and leaves `seats`/`forum`
 * absent on the bare synchronous result rather than reporting a section it
 * never read.
 */
import { agentLabels, readAgentRegistry, resolveAgent } from './bus-identity.js';
import { readBusWorkMineForum } from './bus-work-mine-forum.js';
import { readBusWorkMinePeerDispatch } from './bus-work-mine-peer-dispatch.js';
import { readBusWorkMinePeers } from './bus-work-mine-peers.js';
import { readBusWorkMineTrail } from './bus-work-mine-trail.js';
import { planSeatHandoffs, seatHandoffFeedCitation, seatHandoffRecordMatch, type SeatHandoffsPlan, type SeatOptions } from '../bots/seats.js';
import { readBusWorkMine, type BusWorkMineOptions, type BusWorkMineResult, type BusWorkMineSeat, type BusWorkMineSeats } from './bus-work-mine.js';

/** Seats with pending handoffs a digest shows; `matched` keeps the true total. */
const WORK_MINE_SEATS_MAX = 20;

/**
 * Shape one seat-handoff plan into the digest section. `denotes` is the
 * caller's seat-membership predicate over `{seatId, participantId}`; under a
 * `job` filter a `node-job` record survives when its ref is the job id and a
 * `bus-claim` record survives when `blockedJobIds` — the caller's claim-key
 * to announced-feed-job citation — names the job, the same overlap verdict
 * `claim list --job` applies; a claim key that cites nothing provable stays
 * out of the match — and under a `contains` filter only
 * records whose held-work text carries the needle survive. Seats left with
 * no records drop out and `matched` recounts, so every count stays the
 * filtered total. The section takes no `since`, `priority`, `channel`,
 * `id` or `inReplyTo`: a pending handoff record's `createdAt` stamps the
 * plan read instant, not the held work's age, so no per-record recency
 * exists to filter on, the record carries no wire band, seat work has no
 * per-record room, and a handoff record names no retained envelope id or
 * body citation — every listed record is current evidence and the section
 * stays whole like `channels`.
 */
export function busWorkMineSeatsFromPlan(
  plan: SeatHandoffsPlan,
  denotes: (seat: { seatId: string; participantId: string }) => boolean,
  job?: string,
  contains?: string,
  blockedJobIds?: (claimKey: string) => readonly string[],
): BusWorkMineSeats {
  const needle = contains?.toLowerCase().replace(/\s+/g, ' ').trim();
  const matched: BusWorkMineSeat[] = [];
  for (const entry of plan.seats) {
    if (!entry.eligible || entry.handoffs.length === 0 || !denotes(entry)) continue;
    const handoffs = entry.handoffs.filter(h => seatHandoffRecordMatch(h, job, needle, blockedJobIds));
    if (handoffs.length === 0) continue;
    matched.push({ seatId: entry.seatId, participantId: entry.participantId, state: entry.state,
      handoffs: handoffs.map(h => ({ handoffId: h.handoffId, work: { kind: h.work.kind, ref: h.work.ref },
        branch: h.branch, pr: h.pr })) });
  }
  const seats = matched.slice(0, WORK_MINE_SEATS_MAX);
  return { status: 'ok', matched: matched.length, seats, truncated: matched.length > seats.length };
}

/**
 * The `seats` section alone: resolves the agent's identity labels exactly as
 * the synchronous sections do — the literal ref or any label of the resolved
 * identity, never widened on an unreadable registry — then reads the fleet
 * seat plan under the digest's frozen clock and store roots. A throwing plan
 * read (unreadable roster, coordination table or node store) reports
 * `unavailable`, never an empty plan passed off as fact.
 */
export async function readBusWorkMineSeats(agent: string, options: BusWorkMineOptions = {}): Promise<BusWorkMineSeats> {
  const nowMs = (options.now ?? Date.now)();
  const seatOptions: SeatOptions = {
    ...options.seats,
    fleetRoot: options.seats?.fleetRoot ?? options.root,
    runs: options.seats?.runs ?? options.runsRoot,
    now: options.seats?.now ?? (() => nowMs),
  };
  let plan: SeatHandoffsPlan;
  try { plan = await planSeatHandoffs(seatOptions); }
  catch { return { status: 'unavailable', reason: 'seat-handoff-plan-unreadable' }; }

  const read = readAgentRegistry({ root: options.root });
  const registry = read.status === 'ok' ? read.registry : undefined;
  const identity = registry === undefined ? undefined : resolveAgent(registry, agent);
  const labels = identity === undefined ? [agent] : agentLabels(identity);
  // Under `--job` a `bus-claim` handoff also cites the announced feed jobs
  // its claim key provably blocks — the same overlap verdict `claim list
  // --job` applies: claim-key refs decide on the key text the record
  // carries, while `team:`/`board:` refs resolve through the live
  // coordination rows sharing the key so team targets count too. The
  // citation is the shared `seatHandoffFeedCitation` lazy join `phm bots
  // handoffs` and the unified inbox's seats source run too — the feed read
  // fires once, on the first bus-claim ref the filter meets, under the
  // digest's frozen clock, and a feed that cannot complete leaves those
  // citations absent — the same "unproven stays out" rule every other
  // `--job` section follows.
  // Without `--job` no citation is needed and no extra store scan runs.
  const blockedJobIds = options.job === undefined ? undefined
    : seatHandoffFeedCitation({ root: options.root, now: () => nowMs });
  return busWorkMineSeatsFromPlan(plan,
    seat => seat.seatId === agent || labels.includes(seat.participantId), options.job, options.contains, blockedJobIds);
}

/**
 * The full `work mine` digest: every synchronous section plus the async
 * seat-handoff plan and fleet-forum pending read and the synchronous
 * peer/trail store reads, merged into one
 * `BusWorkMineResult`. An invalid agent or job ref fails fast through
 * `readBusWorkMine` before any async section read runs. The forum read is
 * a single store file and always runs; the peer and trail reads are
 * bounded store scans and always run; `options.includeSeats === false`
 * skips only the seat plan — its roster/coordination/quota reads are the
 * expensive part — and returns the result with `seats` absent, the same
 * shape the synchronous `readBusWorkMine` returns for that section, for
 * callers that do not need seat-handoff work; absent or true keeps the
 * full digest.
 */
export async function readBusWorkMineWithSeats(agent: string, options: BusWorkMineOptions = {}): Promise<BusWorkMineResult> {
  const base = readBusWorkMine(agent, options);
  if (base.status !== 'ok') return base;
  const forum = await readBusWorkMineForum(agent, options);
  const peers = readBusWorkMinePeers(agent, options);
  const peerDispatch = readBusWorkMinePeerDispatch(agent, options);
  const trail = readBusWorkMineTrail(agent, options);
  if (options.includeSeats === false) return { ...base, forum, peers, peerDispatch, trail };
  const seats = await readBusWorkMineSeats(agent, options);
  return { ...base, seats, forum, peers, peerDispatch, trail };
}
