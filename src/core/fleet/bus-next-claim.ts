/** One-shot local coordination; message labels do not authenticate or authorize execution. */
import { BUS_INBOX_MAX_MESSAGES, BUS_INBOX_MAX_READ, listBusInboxAfter, scanBusInbox, type BusInboxReceipt } from './bus-inbox.js';
import { BUS_PRIORITIES, isClaimableWork, type BusPriority } from './bus-envelope.js';
import { groupAddressTopicOf } from './bus-group.js';
import { mutateBusWorkClaim, validBusClaimRequest } from './bus-work-claims.js';
import { agentChannelNameSchema, agentPendingAddressMatcher, agentRefAddressMatcher, readAgentRegistry } from '../agents/bus-identity.js';
import { busBodyInReplyToMatch, busReadContains, busReadContainsMatch } from '../agents/bus-unified.js';
import { busBodyKind } from '../agents/bus-v2-schema.js';

/** Printable routing labels — the same 1-128 char grammar every bus address and read filter carries. */
const label = (value: string): boolean => /^[\x21-\x7e]{1,128}(?![\s\S])/.test(value);

export interface BusNextRequest {
  to: string; owner: string; leaseMs: number; root?: string;
  /** Keep only receipts whose scrubbed one-line summary carries this text —
   * the same `busReadContains`/`busReadContainsMatch` rule every bus read's
   * `--contains` applies, so "claim the next work about X" is one atomic
   * step instead of a filtered list followed by a claim-by-id. */
  contains?: string;
  /** Keep only receipts received at or after this epoch-ms cutoff — the same
   * inclusive `receivedAt >= since` rule `agents bus inbox --since` applies. */
  since?: number;
  /** Keep only receipts received strictly before this epoch-ms cutoff — the
   * exclusive upper bound composing with `since` into one `[since, before)`
   * window, the same `receivedAt < before` rule every bus read's `--before`
   * applies, so the claim can take exactly the slice a bounded read showed
   * and never pick work newer than the window the claimant reviewed. */
  before?: number;
  /** Keep only envelopes in this priority band — the same exact-band match
   * every bus read's `--priority` applies. Ordering already prefers P0, so
   * this narrows the claimable set rather than reordering it. */
  priority?: BusPriority;
  /** Keep only receipts addressed to `group:<name>:*` of one bus channel —
   * the same raw `to`-prefix rule every bus read's `--channel` applies,
   * decided on the address label with no registry dependence, so "claim the
   * next work in channel X" narrows the claimable set to one room's topics
   * the same way `work mine --channel` narrows its next section. */
  channel?: string;
  /** Keep only receipts addressed to a well-formed `group:<room>:<topic>`
   * label carrying this exact topic component — the same group-address
   * topic match every bus read's `--topic` applies, decided on the raw `to`
   * label with no registry dependence, so "claim the next deploy work in
   * any of my rooms" narrows the claimable set the same way `--channel`
   * narrows it to one room and the two compose into one room AND one
   * topic. */
  topic?: string;
  /** Keep only receipts one sender wrote — the same `agentRefAddressMatcher`
   * identity-label rule every bus read's `--from` applies: a ref resolving
   * through the registry matches every label of that identity, an
   * unresolvable ref or unreadable registry keeps exact-label matching, so
   * unknown identity state never widens the claim. */
  from?: string;
  /** Drop receipts sent under every registered spelling of one identity —
   * the same sender-exclusion rule every bus read's `--exclude-from`
   * applies; it composes with `from` (a sender both included and excluded
   * matches nothing). */
  excludeFrom?: string;
  /** Keep only the two-way exchange the `--to` address and one peer name —
   * the same pairwise rule every bus read's `--with` applies through
   * `agentRefAddressMatcher` on both endpoints: one side must carry a label
   * of the `--to` ref (a member-channel `group:` address is a room, never
   * the agent, so channel-addressed work drops exactly like it does under
   * `inbox --with` and `work mine --with`) and the other a label of the
   * peer's, in either direction; an unresolvable ref on either side keeps
   * exact-label matching, so unknown identity state never widens the
   * claim. `--from` alone would also take the peer's room posts, which
   * this filter deliberately excludes — the claimable set stays exactly
   * what `work mine --with`'s next section lists. */
  with?: string;
  /** Keep only the receipt whose own wire id is strictly equal — the same
   * exact-envelope match every bus read's `--id` applies. With `--id` the
   * candidate set is at most one receipt, so `empty`'s `candidates` is 0 or
   * 1: the named envelope is absent or expired, not claimable work, not
   * addressed to `--to`, fails another filter, or is held by a live claim.
   * It composes with every other filter — a targeted claim still cannot
   * pick work the matching read would hide. */
  id?: string;
  /** Keep only receipts whose object body cites this envelope id through its
   * own `inReplyTo` field — the same own-property exact match every bus
   * read's `--in-reply-to` applies via `busBodyInReplyToMatch`, never the
   * `replyTo` alias or a substring. Claimable `kind:'work'` replies carry
   * the citation (the reply-post convention `fleet work-trace` joins on),
   * so "claim the next work answering X" is one filtered claim instead of
   * a read followed by a claim-by-id. */
  inReplyTo?: string;
  /** Keep only receipts whose body carries this exact kind discriminator —
   * the same `busBodyKind` own-field match every bus read's `--body-kind`
   * applies. The claimable set splits cleanly on it: `work` keeps the
   * legacy `{kind:'work'}` convention and `task` the protocol-v1 `task`
   * envelopes, the two shapes `isClaimableWork` accepts. An unrecognized
   * but printable value is an honest empty scan, never an error and never
   * a widened claim. */
  bodyKind?: string;
}
/** `empty` still means no receipt could be claimed, but now carries the honest
 * scan totals so a caller can tell a dry well from held work without a second
 * read: `candidates` is every live claimable envelope addressed to `--to` the
 * bounded scan found that also satisfies the request's `contains`/`since`/
 * `before`/`priority`/`channel`/`topic`/`from`/`excludeFrom`/`with`/`id` filters, and `held` is how many of those answered `conflict` — a
 * live claim on the message id or an overlapping coordination key, which may
 * be the requester's own prior claim. `candidates - held` failed acquire for
 * other reasons (completed, expired, lost, missing, or a receipt that changed
 * mid-claim); expired envelopes never reach the scan, so they are not
 * candidates. Both counts are observed over the filtered scan, never
 * estimated. The failure variant's `skipped` is the tolerant scan's verified
 * damaged-row count, attached only to an inbox-read failure a tolerant probe
 * could verify — the strict claim scan stays the gate (a store it cannot
 * verify is never claimed against), so `skipped` names how much retained
 * damage a readable store held rather than claiming the well was clean;
 * absent when the store itself was unreadable, never an invented 0, and
 * absent on `acquired`/`empty` whose completed strict scan already proved
 * zero damaged rows. `acquired`/`empty` therefore carry no `skipped`. */
export type BusNextResult = { status: 'acquired'; receipt: BusInboxReceipt; token: string; leaseUntil: number }
  | { status: 'empty'; candidates: number; held: number }
  | { status: string; skipped?: number };

/**
 * One failed inbox-scan verdict, qualified by the tolerant scan's verified
 * damaged-row count when a probe can prove one. The strict page read stays
 * the claim gate — it still refuses to pick "next" over a store it cannot
 * verify — but a damaged retained row and a dead store no longer answer the
 * same bare `unavailable`: `skipped` reports the count a tolerant
 * `scanBusInbox` read proved (0 on a clean or verified-missing store), and
 * stays absent only when the probe itself could not read the store, so
 * coverage is unknown rather than invented. The probe runs once per failure,
 * never on the claim path.
 */
function claimScanFailure(status: string, root?: string): BusNextResult {
  const scan = scanBusInbox({ root });
  return scan.source === 'unavailable' ? { status } : { status, skipped: scan.skipped };
}

/**
 * `--to` claims for one agent identity under every routing label that
 * resolves to it — handle, `agent:` address, stable id or alias — or for a
 * `group:<channel>:<topic>` address of a registry channel the identity
 * belongs to, minus the identity's own channel posts: the same membership
 * rule the inbox, wakes and the `work mine` digest's next section apply, so
 * work the digest lists as pending is claimable under the agent's own ref. A
 * `--to` that names no registered identity (a topic such as `fleet.deploy`),
 * membership in no channel and an unreadable registry all keep exact-label
 * matching, so unknown identity state never widens a claim. The `from` and
 * `excludeFrom` sender filters resolve through the same one registry read
 * with `agentRefAddressMatcher` — the rule every bus read's sender filters
 * share — so an unresolvable ref or unreadable registry keeps exact-label
 * matching there too. `with` builds the same pairwise exchange predicate
 * `work mine --with`'s next section applies: `agentRefAddressMatcher` on
 * the `--to` ref and on the peer, either endpoint satisfying one side and
 * the other the peer — a `group:` room address resolves to no identity
 * label on either side, so channel-addressed work never matches.
 */
function claimAddressMatchers(request: BusNextRequest): {
  addressedTo: (to: string, from: string) => boolean;
  from?: (value: string) => boolean;
  excludeFrom?: (value: string) => boolean;
  withExchange?: (to: string, from: string) => boolean;
} {
  const read = readAgentRegistry({ root: request.root });
  const registry = read.status === 'ok' ? read.registry : undefined;
  const withPeer = request.with === undefined ? undefined : agentRefAddressMatcher(request.with, registry);
  const agentAddress = withPeer === undefined ? undefined : agentRefAddressMatcher(request.to, registry);
  return {
    addressedTo: agentPendingAddressMatcher(request.to, registry),
    ...(request.from === undefined ? {} : { from: agentRefAddressMatcher(request.from, registry) }),
    ...(request.excludeFrom === undefined ? {} : { excludeFrom: agentRefAddressMatcher(request.excludeFrom, registry) }),
    ...(withPeer === undefined || agentAddress === undefined ? {} : { withExchange: (to: string, from: string) =>
      (agentAddress(to) && withPeer(from)) || (withPeer(to) && agentAddress(from)) }),
  };
}

/**
 * The read-filter half of a `BusNextRequest`, validated once for every claim
 * surface: `claimNextBusWork` itself and the `validBusWaitClaimRequest` gate
 * the bounded wait and the work loop/pool option validators share, so a
 * malformed filter is `invalid` before any scan — never a widened claim and
 * never a mid-loop `failed`. The rules are exactly the ones the claim scan
 * applies below.
 */
export function validBusNextFilters(request: BusNextRequest): boolean {
  return busReadContains(request.contains) !== null &&
    (request.since === undefined || (Number.isSafeInteger(request.since) && request.since >= 0)) &&
    (request.before === undefined || (Number.isSafeInteger(request.before) && request.before >= 0)) &&
    (request.priority === undefined || BUS_PRIORITIES.includes(request.priority)) &&
    (request.channel === undefined || agentChannelNameSchema.safeParse(request.channel).success) &&
    (request.topic === undefined || agentChannelNameSchema.safeParse(request.topic).success) &&
    (request.from === undefined || label(request.from)) &&
    (request.excludeFrom === undefined || label(request.excludeFrom)) &&
    (request.with === undefined || label(request.with)) &&
    (request.id === undefined || label(request.id)) &&
    (request.inReplyTo === undefined || label(request.inReplyTo)) &&
    (request.bodyKind === undefined || label(request.bodyKind));
}

export function claimNextBusWork(request: BusNextRequest): BusNextResult {
  const claim = { action: 'acquire' as const, id: request.to, owner: request.owner, leaseMs: request.leaseMs, root: request.root };
  if (!validBusClaimRequest(claim)) return { status: 'invalid' };
  const containsNeedle = busReadContains(request.contains);
  if (containsNeedle === null || !validBusNextFilters(request)) return { status: 'invalid' };
  const matchers = claimAddressMatchers(request);
  const channelPrefix = request.channel === undefined ? undefined : `group:${request.channel}:`;
  const candidates: BusInboxReceipt[] = [];
  let cursor = 0, scanned = 0, finished = false;
  // An extra page is needed when a full page ends exactly at the high-water mark.
  for (let page = 0; page <= Math.ceil(BUS_INBOX_MAX_MESSAGES / BUS_INBOX_MAX_READ); page++) {
    const result = listBusInboxAfter(cursor, BUS_INBOX_MAX_READ, { root: request.root });
    if (result.status !== 'ok') return claimScanFailure(result.status, request.root);
    scanned += result.messages.length;
    if (scanned > BUS_INBOX_MAX_MESSAGES || result.nextCursor < cursor) return claimScanFailure('retryable', request.root);
    for (const receipt of result.messages) {
      // The read filters every bus surface shares apply to the claimable set
      // the same way: `since` is the inclusive receivedAt cutoff, `before` the
      // exclusive upper bound composing with it into one [since, before)
      // window, `priority` the exact band, `channel` the raw group:<name>:
      // to-prefix, `topic` the exact topic component of a well-formed
      // group:<room>:<topic> address, `from`/`excludeFrom` the sender
      // identity-label match, `contains` the scrubbed one-line summary and
      // `id` the exact wire id, `inReplyTo` the body's own reply citation
      // and `bodyKind` the body's own kind discriminator, `with` the
      // pairwise exchange the `--to` ref and one peer name — the same
      // rule `work mine --with`'s next section and every bus read's
      // `--with` apply, so a filtered claim can
      // never pick work the matching read would hide, including work newer
      // than its window. The remaining body-citation filters stay off:
      // `job`, `thread` and `result` credit only body kinds claimable work
      // never carries (work.post/work.status/work.result/wake jobIds,
      // worker-handoff taskIds, note/context thread labels, work.result
      // outcomes), and the protocol kind/topic pair is fixed by
      // `isClaimableWork` itself — a protocol envelope claims only as
      // `task` and its topic must equal the `to` address `--to`/`--channel`/
      // `--topic` already scope — so they could only ever narrow to
      // nothing or restate an existing filter.
      if (matchers.addressedTo(receipt.envelope.to, receipt.envelope.from) && isClaimableWork(receipt.envelope.body) &&
          (request.id === undefined || receipt.envelope.id === request.id) &&
          (request.inReplyTo === undefined || busBodyInReplyToMatch(receipt.envelope.body, request.inReplyTo)) &&
          (request.bodyKind === undefined || busBodyKind(receipt.envelope.body) === request.bodyKind) &&
          (request.since === undefined || receipt.receivedAt >= request.since) &&
          (request.before === undefined || receipt.receivedAt < request.before) &&
          (request.priority === undefined || receipt.envelope.priority === request.priority) &&
          (channelPrefix === undefined || receipt.envelope.to.startsWith(channelPrefix)) &&
          (request.topic === undefined || groupAddressTopicOf(receipt.envelope.to) === request.topic) &&
          (matchers.from === undefined || matchers.from(receipt.envelope.from)) &&
          (matchers.excludeFrom === undefined || !matchers.excludeFrom(receipt.envelope.from)) &&
          (matchers.withExchange === undefined || matchers.withExchange(receipt.envelope.to, receipt.envelope.from)) &&
          (containsNeedle === undefined || busReadContainsMatch(receipt.envelope.body, containsNeedle))) {
        candidates.push(receipt);
      }
    }
    if (result.messages.length < BUS_INBOX_MAX_READ) { finished = true; break; }
    if (result.nextCursor <= cursor) return claimScanFailure('retryable', request.root);
    cursor = result.nextCursor;
  }
  if (!finished) return claimScanFailure('retryable', request.root);
  candidates.sort((a, b) => BUS_PRIORITIES.indexOf(a.envelope.priority) - BUS_PRIORITIES.indexOf(b.envelope.priority) || a.cursor - b.cursor);
  let held = 0;
  for (const candidate of candidates) {
    const result = mutateBusWorkClaim({ ...claim, id: candidate.envelope.id });
    if (result.status === 'acquired' && result.token && result.leaseUntil !== undefined) {
      // The ID can have been reclaimed while scanning. Return only the same live
      // receipt that was selected, never an old body paired with a new lease.
      const current = listBusInboxAfter(candidate.cursor - 1, 1, { root: request.root });
      const row = current.status === 'ok' ? current.messages[0] : undefined;
      const { ttl: _ttl, ...selectedEnvelope } = candidate.envelope;
      const { ttl: _currentTtl, ...currentEnvelope } = row?.envelope ?? candidate.envelope;
      if (current.status === 'ok' && Date.now() < result.leaseUntil && row?.cursor === candidate.cursor && row.receivedAt === candidate.receivedAt &&
          JSON.stringify(selectedEnvelope) === JSON.stringify(currentEnvelope)) {
        return { status: 'acquired', receipt: row, token: result.token, leaseUntil: result.leaseUntil };
      }
      const released = mutateBusWorkClaim({ action: 'release', id: candidate.envelope.id, token: result.token, root: request.root });
      if (current.status !== 'ok') return claimScanFailure(current.status, request.root);
      if (!['released', 'lost', 'missing', 'expired', 'mismatched-token'].includes(released.status)) return { status: released.status };
      continue;
    }
    if (['conflict', 'completed', 'expired', 'lost', 'missing'].includes(result.status)) {
      if (result.status === 'conflict') held += 1;
      continue;
    }
    return { status: result.status === 'acquired' ? 'unavailable' : result.status };
  }
  return { status: 'empty', candidates: candidates.length, held };
}
