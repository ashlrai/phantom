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
 * Beside the pending plan the section carries the journaled notice debt —
 * `readSeatHandoffNotices`'s owed set, the same ledger the unified inbox's
 * seats source lists — narrowed to seats the agent denotes, so "which of
 * my seats' handoff notices never confirmed" is one digest read instead of
 * a separate `phm comms inbox --source seats` pass. Seat handoffs are
 * agent work, never owner-blocking, and claims coordinate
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
 * trail source serve. `agentSessions` — the resumable `agent-session.v1`
 * sessions stuck in `rescheduling` — is read by
 * `bus-work-mine-agent-sessions.ts` through the same
 * `inspectAgentSessions` census `phm sessions list`, `agents bus
 * status`'s `agentSessions` probe and the unified inbox's
 * `agent-sessions` source share.
 *
 * These sections are async where the rest of the digest is synchronous:
 * the seat plan reads quota evidence (which can consult a custody
 * subprocess) and the coordination table, and the forum section reads the
 * forum store file, so `readBusWorkMineWithSeats` composes the synchronous
 * `readBusWorkMine` sections with these reads and leaves `seats`/`forum`/
 * `agentSessions` absent on the bare synchronous result rather than
 * reporting a section it never read.
 */
import { agentLabels, readAgentRegistry, resolveAgent } from './bus-identity.js';
import { claimKeyRepoMatch, claimKeysOverlap } from './bus-v2-schema.js';
import { readBusWorkMineAgentSessions } from './bus-work-mine-agent-sessions.js';
import { readBusWorkMineForum } from './bus-work-mine-forum.js';
import { readBusWorkMinePeerDispatch } from './bus-work-mine-peer-dispatch.js';
import { readBusWorkMinePeers } from './bus-work-mine-peers.js';
import { readBusWorkMineTrail } from './bus-work-mine-trail.js';
import { planSeatHandoffs, readSeatHandoffNotices, seatHandoffFeedCitation, seatHandoffRecordMatch,
  type SeatHandoffNoticesRead, type SeatHandoffsPlan, type SeatOptions } from '../bots/seats.js';
import { busWorkMineRepoKey, readBusWorkMine, type BusWorkMineOptions, type BusWorkMineResult, type BusWorkMineSeat,
  type BusWorkMineSeatNotice, type BusWorkMineSeatNotices, type BusWorkMineSeats } from './bus-work-mine.js';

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
 * stays whole like `channels`. `key` keeps only `bus-claim` records
 * whose work ref overlaps the value under the shared `claimKeysOverlap`
 * verdict — the ref IS the claim key the seat holds — while `node-job`
 * refs are job ids, never claim keys, and never match, the same "unknown
 * stays out" rule every other section's key filter follows. `repo`
 * applies the same ref rule under `claimKeyRepoMatch`: only a `bus-claim`
 * record's ref can prove a repo scope (`repo:`/`path:`/`pr:` keys naming
 * it), a `node-job` ref names a job id and never matches.
 */
export function busWorkMineSeatsFromPlan(
  plan: SeatHandoffsPlan,
  denotes: (seat: { seatId: string; participantId: string }) => boolean,
  job?: string,
  contains?: string,
  blockedJobIds?: (claimKey: string) => readonly string[],
  key?: string,
  repo?: string,
): BusWorkMineSeats {
  const needle = contains?.toLowerCase().replace(/\s+/g, ' ').trim();
  const matched: BusWorkMineSeat[] = [];
  for (const entry of plan.seats) {
    if (!entry.eligible || entry.handoffs.length === 0 || !denotes(entry)) continue;
    const handoffs = entry.handoffs.filter(h => seatHandoffRecordMatch(h, job, needle, blockedJobIds) &&
      seatHandoffKeyMatch(h, key) && seatHandoffRepoMatch(h, repo));
    if (handoffs.length === 0) continue;
    matched.push({ seatId: entry.seatId, participantId: entry.participantId, state: entry.state,
      handoffs: handoffs.map(h => ({ handoffId: h.handoffId, work: { kind: h.work.kind, ref: h.work.ref },
        branch: h.branch, pr: h.pr, act: 'seat-handoff-apply' as const })) });
  }
  const seats = matched.slice(0, WORK_MINE_SEATS_MAX);
  return { status: 'ok', matched: matched.length, seats, truncated: matched.length > seats.length };
}

/** A seat-handoff record's `--key` verdict: only a `bus-claim` record's
 * work ref IS a claim key the shared `claimKeysOverlap` verdict can
 * decide; a `node-job` ref is a job id and names no claim scope, so it
 * never matches — the same "unknown stays out" rule every section's key
 * filter follows. */
function seatHandoffKeyMatch(handoff: { work: { kind: string; ref: string } }, key: string | undefined): boolean {
  return key === undefined ||
    (handoff.work.kind === 'bus-claim' && claimKeysOverlap(key, handoff.work.ref));
}

/** A seat-handoff record's `--repo` verdict: only a `bus-claim` record's
 * work ref IS a claim key whose own scope `claimKeyRepoMatch` can place
 * inside the repo — a `node-job` ref is a job id and names no repo, so
 * it never matches, the same "unknown stays out" rule the key filter
 * follows. */
function seatHandoffRepoMatch(handoff: { work: { kind: string; ref: string } }, repo: string | undefined): boolean {
  return repo === undefined ||
    (handoff.work.kind === 'bus-claim' && claimKeyRepoMatch(handoff.work.ref, repo));
}

/**
 * Shape the seat-handoff notice-debt read into the digest's `notices`
 * sub-section — the same `readSeatHandoffNotices` ledger the unified
 * inbox's seats source lists fleet-wide, narrowed to records whose seat
 * the agent denotes through the same `{seatId, participantId}` predicate
 * the pending plan applies. `plan` supplies each roster seat's participant
 * label and projected state for the row's routing fields; a journaled
 * record whose seat left the roster reports `participantId`/`state` null
 * — the debt is real but the seat's current routing is unprovable — and
 * only a literal `seatId` ref can still denote it. `job`/`contains`
 * apply the same `seatHandoffRecordMatch` verdict pending records take —
 * a notice record carries no branch/pr, so contains reads its work ref
 * alone — `since`/`before` bound the journaled `createdAt` on the shared
 * `[since, before)` window (a record carrying no stamp never matches),
 * and `id` keeps the record whose `handoffId` — the journal dedupe id and
 * the bus notice's envelope id when posted — equals it exactly. Every
 * other filter leaves the section whole: a notice record carries no wire
 * band, room, topic, sender pair, thread label or envelope body citation
 * the digest can prove. Rows order newest journaled stamp first, unstamped
 * records last in journal order; `matched` recounts after the filters and
 * `skipped` passes the read's verified damaged-record count through, so a
 * partial journal degrades the section rather than under-reporting the
 * debt.
 */
export function busWorkMineSeatNoticesFromRead(
  read: SeatHandoffNoticesRead,
  plan: SeatHandoffsPlan | undefined,
  denotes: (seat: { seatId: string; participantId: string }) => boolean,
  filters: { job?: string; contains?: string; sinceMs?: number; beforeMs?: number; id?: string; key?: string; repo?: string } = {},
  blockedJobIds?: (claimKey: string) => readonly string[],
): BusWorkMineSeatNotices {
  if (read.status === 'unavailable') return { status: 'unavailable' };
  if (read.status === 'missing') {
    return { status: 'ok', source: 'missing', matched: 0, notices: [], truncated: false, skipped: 0 };
  }
  const needle = filters.contains?.toLowerCase().replace(/\s+/g, ' ').trim();
  const roster = new Map((plan?.seats ?? []).map(entry => [entry.seatId, entry]));
  const matched: { index: number; notice: BusWorkMineSeatNotice }[] = [];
  read.owed.forEach((record, index) => {
    const entry = roster.get(record.seatId);
    if (!denotes({ seatId: record.seatId, participantId: entry?.participantId ?? '' })) return;
    if (!seatHandoffRecordMatch(record, filters.job, needle, blockedJobIds)) return;
    if (!seatHandoffKeyMatch(record, filters.key)) return;
    if (!seatHandoffRepoMatch(record, filters.repo)) return;
    if (filters.id !== undefined && record.handoffId !== filters.id) return;
    const ms = record.createdAt === null ? null : Date.parse(record.createdAt);
    if (filters.sinceMs !== undefined && (ms === null || ms < filters.sinceMs)) return;
    if (filters.beforeMs !== undefined && (ms === null || ms >= filters.beforeMs)) return;
    matched.push({ index, notice: {
      handoffId: record.handoffId, seatId: record.seatId,
      participantId: entry?.participantId ?? null, state: entry?.state ?? null,
      work: { kind: record.work.kind, ref: record.work.ref }, owed: record.owed,
      ...(record.bus === undefined ? {} : { bus: record.bus }),
      ...(record.owner === undefined ? {} : { owner: record.owner }),
      createdAt: record.createdAt,
      act: 'seat-handoff-apply' as const,
    } });
  });
  matched.sort((a, b) => {
    const am = a.notice.createdAt === null ? null : Date.parse(a.notice.createdAt);
    const bm = b.notice.createdAt === null ? null : Date.parse(b.notice.createdAt);
    if (am === null && bm === null) return a.index - b.index;
    if (am === null) return 1;
    if (bm === null) return -1;
    return bm - am || a.index - b.index;
  });
  const notices = matched.slice(0, WORK_MINE_SEATS_MAX).map(row => row.notice);
  return { status: 'ok', source: 'ok', matched: matched.length, notices,
    truncated: matched.length > notices.length, skipped: read.skipped };
}

/**
 * The `seats` section alone: resolves the agent's identity labels exactly as
 * the synchronous sections do — the literal ref or any label of the resolved
 * identity, never widened on an unreadable registry — then reads the fleet
 * seat plan under the digest's frozen clock and store roots. A throwing plan
 * read (unreadable roster, coordination table or node store) reports
 * `unavailable`, never an empty plan passed off as fact — but the
 * notice-debt ledger is independent of the plan, so its proven rows (or its
 * own read state) still attach, the same degraded-floor rule the unified
 * inbox's seats source applies: a corrupt roster never hides owed notices.
 */
export async function readBusWorkMineSeats(agent: string, options: BusWorkMineOptions = {}): Promise<BusWorkMineSeats> {
  const nowMs = (options.now ?? Date.now)();
  const seatOptions: SeatOptions = {
    ...options.seats,
    fleetRoot: options.seats?.fleetRoot ?? options.root,
    runs: options.seats?.runs ?? options.runsRoot,
    now: options.seats?.now ?? (() => nowMs),
  };
  let plan: SeatHandoffsPlan | undefined;
  try { plan = await planSeatHandoffs(seatOptions); } catch { /* the plan side stays unproven */ }
  let noticesRead: SeatHandoffNoticesRead;
  try { noticesRead = await readSeatHandoffNotices(seatOptions); }
  catch { noticesRead = { status: 'unavailable' }; }

  const read = readAgentRegistry({ root: options.root });
  const registry = read.status === 'ok' ? read.registry : undefined;
  const identity = registry === undefined ? undefined : resolveAgent(registry, agent);
  const labels = identity === undefined ? [agent] : agentLabels(identity);
  const denotes = (seat: { seatId: string; participantId: string }) =>
    seat.seatId === agent || labels.includes(seat.participantId);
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
  // `--job` section follows. Pending records and notice-debt records share
  // the one citation. Without `--job` no citation is needed and no extra
  // store scan runs.
  const blockedJobIds = options.job === undefined ? undefined
    : seatHandoffFeedCitation({ root: options.root, now: () => nowMs });
  const notices = busWorkMineSeatNoticesFromRead(noticesRead, plan, denotes,
    { job: options.job, contains: options.contains, sinceMs: options.since,
      beforeMs: options.before, id: options.id, key: options.key,
      repo: busWorkMineRepoKey(options) }, blockedJobIds);
  if (plan === undefined) {
    return { status: 'unavailable', reason: 'seat-handoff-plan-unreadable', notices };
  }
  const seats = busWorkMineSeatsFromPlan(plan, denotes, options.job, options.contains, blockedJobIds,
    options.key, busWorkMineRepoKey(options));
  if (seats.status !== 'ok') return seats;
  return { ...seats, notices };
}

/**
 * The full `work mine` digest: every synchronous section plus the async
 * seat-handoff plan, fleet-forum pending read and agent-session census
 * and the synchronous peer/trail store reads, merged into one
 * `BusWorkMineResult`. An invalid agent or job ref fails fast through
 * `readBusWorkMine` before any async section read runs. The forum read is
 * always included and consults the work feed for claim-key filters.
 * The peer and trail reads are bounded store scans and always run. The
 * agent-session census is a bounded session-log fold and always runs — it is fleet-wide pending
 * work like `sessions`/`subagents`, not seat-scoped, so
 * `options.includeSeats === false` does not skip it (that flag exists to
 * skip the seat plan's expensive quota/coordination reads, which the
 * census never performs); `includeSeats === false` skips only the seat
 * plan and returns the result with `seats` absent, the same
 * shape the synchronous `readBusWorkMine` returns for that section, for
 * callers that do not need seat-handoff work; absent or true keeps the
 * full digest.
 */
export async function readBusWorkMineWithSeats(agent: string, options: BusWorkMineOptions = {}): Promise<BusWorkMineResult> {
  // One frozen instant for the whole digest: `readBusWorkMine` samples
  // `options.now` once for its synchronous sections, and each async section
  // must judge live-versus-expired at that same instant — the `now` option's
  // documented contract is "frozen once so every section reads the same
  // instant". Without this pin each async read would sample `Date.now` at
  // its own scan time and a lease boundary crossed mid-digest could give
  // contradictory verdicts across sections of one `work mine` answer.
  const nowMs = (options.now ?? Date.now)();
  const frozen: BusWorkMineOptions = { ...options, now: () => nowMs };
  const base = readBusWorkMine(agent, frozen);
  if (base.status !== 'ok') return base;
  const forum = await readBusWorkMineForum(agent, frozen);
  const peers = readBusWorkMinePeers(agent, frozen);
  const peerDispatch = readBusWorkMinePeerDispatch(agent, frozen);
  const trail = readBusWorkMineTrail(agent, frozen);
  const agentSessions = await readBusWorkMineAgentSessions(frozen);
  if (options.includeSeats === false) return { ...base, forum, peers, peerDispatch, trail, agentSessions };
  const seats = await readBusWorkMineSeats(agent, frozen);
  return { ...base, seats, forum, peers, peerDispatch, trail, agentSessions };
}
