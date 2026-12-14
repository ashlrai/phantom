/**
 * The `peerDispatch` section of `agents bus work mine`: the peer work
 * results this agent's enrolled callsigns still owe — the per-agent
 * slice of the unpublished backlog the unified inbox's `peer-dispatch`
 * source lists fleet-wide and `agents bus status`'s `peerDispatch`
 * probe counts, which until now no per-agent surface showed: the
 * proposing peer waits on the bus for a `work.result` the private
 * `agentnet/work-dispatch.json` journal recorded but never confirmed
 * published (`sent` trails `outcome`, or was never written — the same
 * `sent !== outcome` rule `consumePeerWork`'s publish pass and the
 * peer-bus admission check apply), and only a session authenticated as
 * the consuming callsign can publish it (`peers dispatch --apply`
 * filters `r.consumer === consumer.callsign`), so the pending work
 * belongs to exactly the callsigns this agent's live peer bindings
 * denote.
 *
 * The callsigns come from the same `busWorkMinePeerCalls` resolution
 * the `peers` section runs — the live bindings whose `lane` or
 * `callsign` is one of the labels the agent denotes — so an agent
 * denoting no enrolled callsign has a verified-empty section, never an
 * unknown one, and the journal resolves under the same bus root the
 * peer verbs read (`options.root ?? agentnetPaths().busRoot`). A
 * missing journal is a verified-empty dispatch plane (dispatch never
 * ran); an unreadable one reports `unavailable`, never an invented
 * empty backlog. Receipts whose `sent` already equals `outcome` are
 * published and never list; the journal's receipt creation `at` stamps
 * when dispatch journaled the work, not when the outcome last moved —
 * that move is unjournaled — so the section takes no `since`/`before`
 * window (the same "pending age is unknown" rule the unified inbox's
 * peer-dispatch source keeps `since: null` under) and reports `at` as
 * evidence only. `job`, `id`, `result` and `contains` are the filters
 * a journal receipt can prove — the peer-announced `jobId`, the
 * `pw-…` receipt id `peers dispatch` results report, the
 * `WORK_RESULT_OUTCOMES` outcome code and the displayed id fields —
 * while every envelope dim (`channel`, `topic`, `from`, `excludeFrom`,
 * `with`, `inReplyTo`, `bodyKind`, `thread`, `priority`, `since`,
 * `before`) stays whole: a dispatch receipt is not a bus envelope, so
 * it carries no wire band, room address, sender label, reply citation,
 * body kind or thread label to match — the same "unsupported dims stay
 * unfiltered" rule `seats` and `forum` follow, never a widened or
 * guessed match. `key` is the one dim a receipt answers through its
 * `jobId`: the peer-announced id is the feed job's own citation, so
 * the section keeps only receipts whose job a feed `work.post`
 * declares claim keys overlapping the query under the shared
 * `busWorkFeedJobIdsBlockedByKey` join the unified inbox's
 * peer-dispatch items and this digest's `agentSessions` section
 * already apply — "which unpublished peer results touch my claim
 * scope" is one filtered read instead of an empty section that hid
 * pending work the unified inbox lists. The feed read resolves under
 * the same `busRoot` the journal and bus store share and fires lazily
 * on the first surviving receipt; a feed that cannot complete leaves
 * every jobId unproven, so the section stays honestly empty — never a
 * guessed match.
 *
 * Read-only like every digest section: the bindings and journal are
 * read through the same canonical readers the peer verbs use, the
 * digest's frozen clock is the read's instant, and a throwing or
 * unverifiable input reports `unavailable`, never an empty backlog
 * passed off as fact. Peer labels are routing data, never authenticated
 * identity; an unpublished result grants no execution, dispatch, claim
 * or send authority — `phm agentnet peers dispatch --apply` owns the
 * publish.
 */
import { busWorkMinePeerCalls } from './bus-work-mine-peers.js';
import { busWorkFeedJobIdsBlockedByKey, busWorkFeedJobIdsInRepo, readBusWorkFeed } from './bus-work-feed-read.js';
import { readWorkDispatchJournal, type WorkDispatchReceipt } from '../agentnet/work-dispatch-journal.js';
import type { WorkResultOutcome } from './bus-v2-schema.js';
import { busWorkMineRepoKey, type BusWorkMineActVerb, type BusWorkMineOptions } from './bus-work-mine.js';

/** Unpublished peer work results a digest shows, newest receipt first; `matched` keeps the true total. */
const WORK_MINE_PEER_DISPATCH_MAX = 20;

/** One journal receipt whose recorded outcome was never confirmed published. */
export interface BusWorkMinePeerDispatchItem {
  /** Journal receipt id (`pw-<hash>`) — the id `peers dispatch` results report and the stem of the `work.result` wire id `${receiptId}-${outcome}` the publish posts. */
  receiptId: string;
  /** Proposing peer callsign — a peer label, never an authenticated identity. */
  peer: string;
  /** This host's enrolled callsign that consumed the work and owes the publish — a peer label. */
  consumer: string;
  /** Peer-announced job id the result reports — the `job` filter's match field and the `jobIds` citation every other surface carries. */
  jobId: string;
  /** Local queue job id (`peer-work-<hash>`) the result reports against. */
  queueId: string;
  /** Latest recorded outcome — the `WORK_RESULT_OUTCOMES` code the peer still waits for; the `result` filter's match field. */
  outcome: WorkResultOutcome;
  /** Outcome last confirmed published; absent when the result never posted — present and different from `outcome` is why the item still lists (the peer saw the earlier outcome, not this one). */
  sent?: WorkResultOutcome;
  /** Why the latest outcome was recorded — the peer-dispatch refusal reason, when the journal kept one. */
  reason?: string;
  /** Receipt creation instant, epoch ms — when dispatch journaled the work. NOT the pending-since: the outcome's last move is unjournaled, so pending age stays unknown and no `since`/`before` filter applies. */
  at: number;
  /** The publish surface that clears this receipt — `'peer-dispatch-apply'`
   * (`phm agentnet peers dispatch --apply`, which only a session
   * authenticated as the item's `consumer` callsign can run) — present on
   * every listed item; the field names the verb, never a grant. */
  act?: BusWorkMineActVerb;
}

export type BusWorkMinePeerDispatch =
  | { status: 'ok'; matched: number; items: BusWorkMinePeerDispatchItem[]; truncated: boolean }
  | { status: 'unavailable'; reason: string };

/**
 * The `peerDispatch` section alone: resolves the agent's denoted live
 * peer callsigns through the shared `busWorkMinePeerCalls` read, then
 * keeps the journal receipts those callsigns consumed whose `sent`
 * trails `outcome` — the same unpublished rule the unified inbox's
 * peer-dispatch source and `agents bus status`'s `peerDispatch` probe
 * count, narrowed to this agent. A missing bindings file or journal is
 * a verified-empty peer plane; an unreadable bindings file or journal
 * reports `unavailable`, never an invented empty backlog. Receipt ids
 * dedupe defensively — a hand-edited journal could repeat one and one
 * pending thing must stay one item, the same rule the unified inbox
 * applies.
 */
export function readBusWorkMinePeerDispatch(agent: string, options: BusWorkMineOptions = {}): BusWorkMinePeerDispatch {
  const unavailable = (reason: string): BusWorkMinePeerDispatch => ({ status: 'unavailable', reason });
  const nowMs = (options.now ?? Date.now)();
  if (!Number.isSafeInteger(nowMs) || nowMs < 0) return unavailable('peer-clock-invalid');

  const calls = busWorkMinePeerCalls(agent, options, nowMs);
  if (calls.status === 'unavailable') return unavailable(calls.reason);
  const { callsigns, busRoot } = calls;
  if (callsigns.size === 0) return { status: 'ok', matched: 0, items: [], truncated: false };

  const journal = readWorkDispatchJournal(busRoot);
  if (journal.status === 'unavailable') return unavailable('peer-dispatch-journal-unavailable');
  if (journal.status === 'missing') return { status: 'ok', matched: 0, items: [], truncated: false };

  // The `--key`/`--repo` join is lazy: the feed read fires once, on the
  // first surviving receipt, under the same `busRoot` the journal and
  // bus store share — the same citation join the unified inbox's
  // peer-dispatch `jobIds` and this digest's `agentSessions` section
  // run, with the repo leg decided by the same feed's `repo` field. A
  // feed that cannot complete leaves both job-id sets empty, so every
  // jobId stays unproven under either scope filter — the same "unknown
  // stays out" rule the feed-dependent sections follow; both filters
  // compose conjunctively.
  const repoKey = busWorkMineRepoKey(options);
  let scopeJobIds: { key?: ReadonlySet<string>; repo?: ReadonlySet<string> } | undefined;
  const scopeBlocked = (jobId: string): boolean => {
    if (options.key === undefined && repoKey === undefined) return true;
    if (scopeJobIds === undefined) {
      try {
        const feed = readBusWorkFeed({ root: busRoot, now: () => nowMs });
        scopeJobIds = feed.status === 'ok'
          ? {
              ...(options.key === undefined ? {} : { key: new Set(busWorkFeedJobIdsBlockedByKey(feed.jobs, options.key)) }),
              ...(repoKey === undefined ? {} : { repo: busWorkFeedJobIdsInRepo(feed.jobs, repoKey) }),
            }
          : {};
      } catch { scopeJobIds = {}; }
    }
    return (options.key === undefined || scopeJobIds.key?.has(jobId) === true) &&
      (repoKey === undefined || scopeJobIds.repo?.has(jobId) === true);
  };

  const containsNeedle = options.contains === undefined ? undefined
    : options.contains.toLowerCase().replace(/\s+/g, ' ').trim();
  const item = (receipt: WorkDispatchReceipt): BusWorkMinePeerDispatchItem => ({
    receiptId: receipt.receiptId, peer: receipt.peer, consumer: receipt.consumer,
    jobId: receipt.jobId, queueId: receipt.queueId, outcome: receipt.outcome,
    ...(receipt.sent === undefined ? {} : { sent: receipt.sent }),
    ...(receipt.reason === undefined ? {} : { reason: receipt.reason }),
    at: receipt.at,
    act: 'peer-dispatch-apply',
  });
  // `contains` matches the same displayed id fields the human line shows —
  // every field is schema-constrained (callsigns, hex ids, outcome and
  // reason codes, the job label), so the haystack carries no free text a
  // secret could hide in.
  const haystack = (receipt: WorkDispatchReceipt): string =>
    [receipt.peer, receipt.consumer, receipt.jobId, receipt.queueId, receipt.receiptId,
      receipt.outcome, receipt.sent ?? '', receipt.reason ?? ''].join(' ').toLowerCase();

  const seen = new Set<string>();
  const matched: BusWorkMinePeerDispatchItem[] = [];
  for (const receipt of journal.receipts) {
    // Published results never list: `sent === outcome` is the journal's own
    // proof the peer saw this outcome. `sent` trailing `outcome` — or never
    // written — is the pending backlog `peers dispatch --apply` publishes.
    if (receipt.sent === receipt.outcome) continue;
    if (!callsigns.has(receipt.consumer)) continue;
    if (seen.has(receipt.receiptId)) continue;
    if (options.job !== undefined && receipt.jobId !== options.job) continue;
    if (options.id !== undefined && receipt.receiptId !== options.id) continue;
    if (options.result !== undefined && receipt.outcome !== options.result) continue;
    if (!scopeBlocked(receipt.jobId)) continue;
    if (containsNeedle !== undefined && containsNeedle !== '' &&
        !haystack(receipt).includes(containsNeedle)) continue;
    seen.add(receipt.receiptId);
    matched.push(item(receipt));
  }
  matched.sort((a, b) => b.at - a.at || a.receiptId.localeCompare(b.receiptId));
  const items = matched.slice(0, WORK_MINE_PEER_DISPATCH_MAX);
  return { status: 'ok', matched: matched.length, items,
    truncated: matched.length > items.length };
}
