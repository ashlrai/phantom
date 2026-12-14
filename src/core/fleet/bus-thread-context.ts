import { isProxy } from 'node:util/types';
import { scanBusInbox, type BusInboxOptions, type BusInboxReceipt } from './bus-inbox.js';
import { BUS_PRIORITIES, type BusPriority } from './bus-envelope.js';
import { groupAddressTopicOf } from './bus-group.js';
import { annotateLiveEvidence, busBodyInReplyToMatch, busBodyJobMatch, busReadContains, busReadContainsMatch,
  type BusEnvelopeLookupJob } from '../agents/bus-unified.js';
import { agentChannelNameSchema, agentPendingAddressMatcher, agentRefAddressMatcher, readAgentRegistry, resolveAgent } from '../agents/bus-identity.js';
import { busBodyClaimKeyMatch, busBodyKind, busBodyRepoMatch, busBodyResultOutcome, busBodyThread, parseClaimKey,
  WORK_RESULT_OUTCOMES, type WorkResultOutcome } from '../agents/bus-v2-schema.js';
import { busWorkFeedRepoKey } from '../agents/bus-work-feed-read.js';

/** Select data correlations only; routing labels and message bodies confer no authority. */
export function projectBusThread(rows: readonly BusInboxReceipt[], id: string): BusInboxReceipt[] {
  if (!rows.some(row => row.envelope.id === id)) return [];
  const children = new Map<string, BusInboxReceipt[]>();
  for (const row of rows) {
    const body = row.envelope.body;
    if (!body || typeof body !== 'object' || isProxy(body) || Array.isArray(body)) continue;
    const proto = Object.getPrototypeOf(body);
    if (proto !== Object.prototype && proto !== null) continue;
    const property = Object.getOwnPropertyDescriptor(body, 'inReplyTo');
    if (!property?.enumerable || !('value' in property) || typeof property.value !== 'string') continue;
    const list = children.get(property.value) ?? [];
    list.push(row);
    children.set(property.value, list);
  }
  const selected = new Set([id]), pending = [id];
  for (let i = 0; i < pending.length; i++) {
    for (const row of children.get(pending[i]!) ?? []) {
      if (!selected.has(row.envelope.id)) {
        selected.add(row.envelope.id);
        pending.push(row.envelope.id);
      }
    }
  }
  const emitted = new Set<string>();
  return [...rows].sort((a, b) => a.cursor - b.cursor).filter(row => {
    const key = row.envelope.id;
    if (!selected.has(key) || emitted.has(key)) return false;
    emitted.add(key);
    return true;
  });
}

/**
 * One retained thread receipt plus, when the read asked for live evidence,
 * the same per-message annotations `agents bus inbox`, `agents bus channel
 * read` and `agents bus show` report: `held`/`holder` on claimable work and
 * worker-handoff bodies — whether a taken message-id claim or a live
 * coordination hold provably covers the exact receipt, `held` false proof of
 * free and null a hold store that could not be read — `job` on bodies that
 * name a job (the live feed state of the cited job, or the feed's own
 * refusal/unavailable state), and `fromAgent`, the registered handle of the
 * sender label or null — a label is never authentication. Every field stays
 * absent on a raw read and on a body kind the annotation does not cover —
 * never guessed.
 */
export interface BusThreadMessage extends BusInboxReceipt {
  held?: boolean | null;
  holder?: string | null;
  job?: BusEnvelopeLookupJob;
  fromAgent?: string | null;
}

/** Printable ASCII routing labels, the same constraint the wire token fields and every bus read filter share. */
const label = (value: unknown): value is string =>
  typeof value === 'string' && /^[\x21-\x7e]{1,128}(?![\s\S])/.test(value);

/** Largest `--limit` page the reply-chain reads accept — the same bound `phm bus` list reads keep. */
export const BUS_THREAD_READ_LIMIT_MAX = 1_000;

/**
 * The read filters the reply-chain read shares with every other bus read —
 * the `fleet bus-follow`/`fleet_bus_inbox`/`agents bus inbox` family minus
 * the filters that name the read itself (`id` roots the chain here) or the
 * protocol-v1 delivery axes the chain does not carry (`kind`, `topic` — the
 * `protocol.kind`/`protocol.topic` fields those reads filter on; the
 * group-address `topic` is an address filter like `channel`, so it joins
 * the set). Every field is
 * optional and conjunctive: a chain member must satisfy all of them to stay
 * in `messages`. The filters narrow the projected members only — they never
 * change which envelopes the `inReplyTo` walk selects, so `rootFound`,
 * `scannedThrough`, `complete` and `sourceFailure` keep describing the
 * unfiltered chain exactly as an unfiltered read reports them, and a root
 * that exists but whose every member a filter excludes still reports
 * `rootFound: true` with an empty `messages` — a proven miss only ever
 * means the root itself is absent.
 *
 * `to`/`from`/`excludeFrom` are routing refs resolved once against the
 * server-side registry under the same exact-label fallback every bus read
 * applies — `to` keeps the addressed-to rule (`agentPendingAddressMatcher`,
 * channel posts the sender identity wrote itself excluded), `from` keeps
 * the sender-inclusion rule and `excludeFrom` the sender-exclusion rule
 * (`agentRefAddressMatcher`); an unreadable registry or unresolvable ref
 * keeps exact-label matching, never widening. `with` keeps only the
 * two-way exchange the `to` ref and one peer name — the same pairwise
 * rule `phm messages --agent --with`, `agents conversations --with`,
 * `work mine --with` and the v1 claim scan's `--with` apply, decided on
 * each member's own `to`/`from` endpoints through
 * `agentRefAddressMatcher` on both refs: one endpoint a label of the
 * `to` identity, the other a label of the peer, in either direction, so
 * a chain member the agent sent to the peer and one the peer sent back
 * both stay while mail to or from anyone else drops — a `group:` room
 * address resolves to no identity label on either side, so
 * channel-addressed members never match. The pairwise replaces the
 * `to` addressed-to predicate rather than narrowing it, the way
 * `phm messages --agent --with` swaps the agent-membership clause for
 * the exchange, so both legs of the dialogue list; `with` requires
 * `to`: with no addressed agent there is no exchange for the pairwise
 * rule to bind. `channel` keeps members
 * addressed to `group:<channel>:*`; `topic` keeps members whose `to`
 * parses to that exact topic component of a well-formed
 * `group:<room>:<topic>` address through the shared `groupAddressTopicOf` —
 * the same match every other bus read's `--topic` applies, composing with
 * `channel` into one room AND one topic while an agent address, a bare
 * `group:<room>` or a malformed topic never matches; `job` the
 * `busBodyJobMatch` citation
 * rule; `priority` the exact P0..P3 band; `thread` the `busBodyThread`
 * label on note/context bodies; `inReplyTo` the own-property
 * `busBodyInReplyToMatch` citation; `bodyKind` the `busBodyKind`
 * discriminator; `result` the `busBodyResultOutcome` outcome;
 * `key` the `busBodyClaimKeyMatch`/`claimKeysOverlap` verdict every other
 * bus read's claim-key filter applies — a `work.post` body's `claimKeys`
 * entry or a `work.claim`/`work.release`/`work.result` body's own
 * `claimKey` overlapping the validated v2 claim key, every other body kind
 * and a body declaring no key never matching; `repo` the
 * `busBodyRepoMatch`/`busWorkFeedRepoKey` verdict every other bus read's
 * `--repo` applies — a `work.post` body's own `repo` slug equal
 * case-insensitively or any claim key the body declares repo-scoped to it
 * (`repo:`/`path:`/`pr:`; a `queue:` key names no repo), every other body
 * kind and a body naming no repo never matching; `since`/`before` the
 * `[since, before)` receivedAt window (`since` inclusive, `before`
 * exclusive); `contains` the bounded
 * `busReadContainsMatch` needle over the scrubbed one-line summary, never
 * the raw body. Filtering is not authentication.
 */
export interface BusThreadFilters {
  to?: string;
  from?: string;
  excludeFrom?: string;
  /** Peer routing ref naming the other half of the `to`↔peer exchange —
   * requires `to`; the pairwise verdict binds identity labels on both
   * ends, in either direction, replacing the `to` addressed-to predicate
   * so channel-addressed members never match and both legs list. */
  with?: string;
  channel?: string;
  /** Keep only members addressed to a well-formed `group:<room>:<topic>`
   * label carrying this exact topic component — decided on the raw `to`
   * through `groupAddressTopicOf` with no registry dependence, so an agent
   * address, a bare `group:<room>` or a malformed topic never matches. */
  topic?: string;
  job?: string;
  priority?: BusPriority;
  thread?: string;
  since?: number;
  before?: number;
  contains?: string;
  inReplyTo?: string;
  bodyKind?: string;
  result?: WorkResultOutcome;
  /** Keep only members whose body declares a claim key overlapping this
   * validated v2 claim key — the same `busBodyClaimKeyMatch`/
   * `claimKeysOverlap` verdict every other bus read's `--key` applies. */
  key?: string;
  /** Keep only members whose body provably scopes to this owner/name repo —
   * the same `busBodyRepoMatch` verdict and `busWorkFeedRepoKey`
   * normalization every other bus read's `--repo` applies: a `work.post`
   * body's own `repo` slug equal case-insensitively, or any claim key the
   * body declares (`repo:`/`path:`/`pr:`; `queue:` names no repo) scoped to
   * it, every other body kind and a body naming no repo never matching. */
  repo?: string;
}

/**
 * The `validBusFollowRequest` rule applied to the thread filter set: every
 * label-shaped field takes the printable routing-label grammar, `channel`
 * the strict channel-name schema, `priority`/`result` their enums,
 * `since`/`before` safe non-negative epoch-ms integers and `contains` the
 * shared `busReadContains` bound. Callers run this before `readBusThread` —
 * an invalid filter is a usage error on the CLI surfaces and a refused
 * argument on the MCP tool, never a silently ignored or widened read.
 */
export function validBusThreadFilters(filters: BusThreadFilters | undefined): boolean {
  if (filters === undefined) return true;
  return (filters.to === undefined || label(filters.to)) &&
    (filters.from === undefined || label(filters.from)) &&
    (filters.excludeFrom === undefined || label(filters.excludeFrom)) &&
    (filters.with === undefined || label(filters.with)) &&
    // `with` binds the `to` anchor into the pairwise exchange — with no
    // addressed agent there is no exchange for the peer to pair with, the
    // same refusal `fleet bus-follow --with` and `phm messages --agent
    // --with` apply.
    (filters.with === undefined || filters.to !== undefined) &&
    (filters.channel === undefined || agentChannelNameSchema.safeParse(filters.channel).success) &&
    (filters.topic === undefined || agentChannelNameSchema.safeParse(filters.topic).success) &&
    (filters.job === undefined || label(filters.job)) &&
    (filters.priority === undefined || BUS_PRIORITIES.includes(filters.priority)) &&
    (filters.thread === undefined || label(filters.thread)) &&
    (filters.since === undefined || (Number.isSafeInteger(filters.since) && filters.since >= 0)) &&
    (filters.before === undefined || (Number.isSafeInteger(filters.before) && filters.before >= 0)) &&
    busReadContains(filters.contains) !== null &&
    (filters.inReplyTo === undefined || label(filters.inReplyTo)) &&
    (filters.bodyKind === undefined || label(filters.bodyKind)) &&
    (filters.result === undefined || (WORK_RESULT_OUTCOMES as readonly string[]).includes(filters.result)) &&
    // `key` takes the v2 claim-key grammar `parseClaimKey` owns — wider
    // than the printable-label bound every other filter keeps, since a
    // `path:` glob may carry spaces — so a malformed key is an invalid
    // filter, never a widened match.
    (filters.key === undefined || parseClaimKey(filters.key) !== undefined) &&
    // `repo` takes the owner/name repo-slug grammar `busWorkFeedRepoKey`
    // owns — the same normalization every other bus read's `--repo`
    // applies — so a malformed slug is an invalid filter, never a widened
    // or emptied chain.
    (filters.repo === undefined || busWorkFeedRepoKey(filters.repo) !== undefined);
}

export interface BusThreadOptions extends BusInboxOptions {
  /**
   * Annotate each thread message with the live evidence `agents bus inbox`,
   * `agents bus channel read` and `agents bus show` report — `held`/`holder`
   * on claimable work and worker-handoff bodies, `job` on job-citing bodies,
   * `fromAgent` on every row — through the same shared annotation those
   * reads apply, so a thread answers "is this work already claimed" and
   * "where does the cited job stand" without a `show` per message. Off by
   * default: callers that only need the retained envelopes (the worker-run
   * prompt section) never pay for the hold-store, feed and registry reads
   * the evidence costs. Read-only either way — the annotation reads the
   * same stores the unified reads do and writes nothing.
   */
  liveEvidence?: boolean;
  /**
   * The shared bus-read filters applied to the projected chain members —
   * see `BusThreadFilters`. The walk, TTL recheck and `inReplyTo`
   * selection are unaffected: filters only decide which already-selected
   * members `messages` carries, so `rootFound` still reports whether the
   * root itself is live. Callers validate with `validBusThreadFilters`
   * first; the read applies the fields as given.
   */
  filters?: BusThreadFilters;
  /**
   * Cap the listed chain members: the first `limit` rows of the filtered
   * cursor order, `matched` reporting the filtered total before the slice
   * and `omitted` the members beyond the shown page — the same
   * honest-truncation pair `busBoardPageRows` and `agents bus claim list
   * --limit` report, so a capped read never passes a truncated slice off
   * as the whole chain. Without `limit` every member returns and no counts
   * are invented. Callers validate `limit` is an integer in
   * 1..BUS_THREAD_READ_LIMIT_MAX before the store is touched — an invalid
   * value is a usage error on the CLI surfaces and a refused argument on
   * the MCP tool, the same split the filters keep; the read itself only
   * ever sees a validated bound. Live evidence annotates the shown page
   * only, so a hidden member never costs the hold-store, feed or registry
   * reads the annotation makes.
   */
  limit?: number;
}

export interface BusThreadResult {
  schema: 'fleet.bus-thread.v1';
  requestedId: string;
  rootFound: boolean;
  messages: BusThreadMessage[];
  /**
   * The reply-chain member count before `filters` narrowed `messages` —
   * every live receipt the `inReplyTo` walk selected, including the members
   * a read filter excluded. Equals `messages.length` on an unfiltered read;
   * larger when filters hid chain members, so a consumer can tell an
   * honest no-match (`rootFound` with `messages: []`) from a chain that was
   * genuinely small. Never fabricated: it is `projected.length`, the same
   * live set `messages` is drawn from.
   */
  total: number;
  /**
   * Every filter-matched chain member before the `--limit` slice — the
   * true filtered total, present only when the read asked for a page.
   * Equals `total` when no filter hid members.
   */
  matched?: number;
  /** Filter-matched members beyond the shown `messages` page; present only with `matched`. */
  omitted?: number;
  scannedThrough: number;
  complete: boolean;
  sourceFailure: string | null;
  /**
   * Damaged retained rows the tolerant store scan skipped while reading —
   * 0 on a clean scan or a verified-absent store, the verified count
   * otherwise, so a chain projected over partial coverage never passes as
   * complete. Absent when the store itself is unreadable or the scan never
   * ran: an unproven coverage stays unknown, never an invented 0.
   */
  skipped?: number;
}

/**
 * The sender-handle decoration `bus show`, `agents bus inbox` and
 * `channel read` apply to every row: the registered handle of the
 * envelope's `from` label, or null — an unreadable registry or an
 * unresolvable label stays null, never a guessed name.
 */
function annotateThreadSenders(messages: BusThreadMessage[], options: BusInboxOptions): void {
  const read = readAgentRegistry(options);
  const registry = read.status === 'ok' ? read.registry : undefined;
  for (const message of messages) {
    message.fromAgent = registry === undefined ? null
      : resolveAgent(registry, message.envelope.from)?.handle ?? null;
  }
}

/**
 * The per-member predicate `filters` describes — the same matcher set
 * `followBusStream` builds once per read: the addressed-to, channel,
 * topic, sender-include/exclude, job, reply-citation, priority, body-kind,
 * work-result, thread-label, claim-key, repo-scope, receivedAt-window and
 * contains
 * rules every bus read shares, resolved against one registry read so a
 * thread can never disagree with the inbox or follow about what a ref or
 * needle names. `with` swaps the `to` addressed-to predicate for the
 * pairwise exchange predicate the claim scan, `work mine --with`,
 * `phm messages --agent --with` and `agents conversations --with` build:
 * `agentRefAddressMatcher` on the `to` ref and on the peer, either
 * endpoint satisfying one side and the other the peer — a `group:` room
 * address resolves to no identity label on either side, so
 * channel-addressed members never match, and both legs of the exchange
 * list. Returns undefined when
 * no filter is set.
 */
function busThreadRowFilter(filters: BusThreadFilters, options: BusInboxOptions): ((row: BusInboxReceipt) => boolean) | undefined {
  if (Object.values(filters).every(value => value === undefined)) return undefined;
  const registryRead = filters.to === undefined && filters.from === undefined && filters.excludeFrom === undefined &&
    filters.with === undefined
    ? undefined : readAgentRegistry(options);
  const registry = registryRead?.status === 'ok' ? registryRead.registry : undefined;
  const channelPrefix = filters.channel === undefined ? undefined : `group:${filters.channel}:`;
  const fromMatch = filters.from === undefined ? undefined : agentRefAddressMatcher(filters.from, registry);
  const excludeFromMatch = filters.excludeFrom === undefined ? undefined : agentRefAddressMatcher(filters.excludeFrom, registry);
  // The caller ran validBusThreadFilters, so `with` always arrives beside
  // `to`; both refs still resolve through the same one registry read with
  // exact-label fallback, so an unresolvable ref or unreadable registry
  // keeps literal-label matching and never widens the exchange.
  const withExchange = filters.with === undefined || filters.to === undefined ? undefined : (() => {
    const agentAddress = agentRefAddressMatcher(filters.to!, registry);
    const peerMatch = agentRefAddressMatcher(filters.with!, registry);
    return (to: string, from: string) =>
      (agentAddress(to) && peerMatch(from)) || (peerMatch(to) && agentAddress(from));
  })();
  // `with`+`to` is the exchange read, not an addressed-to narrowing: the
  // pairwise rule `work mine --with`, `phm messages --agent --with` and
  // `agents conversations --with` share replaces the addressed-to
  // predicate the way `--agent`'s membership clause does there, so the
  // chain's both directions of the exchange list — conjoining the
  // addressed-to rule on top would keep only the peer's inbound leg and
  // hide the asks the exchange is reconstructed to show.
  const addressedTo = filters.to === undefined || withExchange !== undefined
    ? undefined : agentPendingAddressMatcher(filters.to, registry);
  // The caller ran validBusThreadFilters, so the needle is normalized text or absent.
  const containsNeedle = busReadContains(filters.contains) ?? undefined;
  // `repo` normalizes through the same `busWorkFeedRepoKey` every other bus
  // read's `--repo` applies; a value that fails it (a caller that skipped
  // validation) fails closed — no member can prove the scope, so none match.
  const repoKey = filters.repo === undefined ? undefined : busWorkFeedRepoKey(filters.repo);
  return row => {
    const envelope = row.envelope;
    if (addressedTo !== undefined && !addressedTo(envelope.to, envelope.from)) return false;
    if (withExchange !== undefined && !withExchange(envelope.to, envelope.from)) return false;
    if (channelPrefix !== undefined && !envelope.to.startsWith(channelPrefix)) return false;
    if (filters.topic !== undefined && groupAddressTopicOf(envelope.to) !== filters.topic) return false;
    if (filters.inReplyTo !== undefined && !busBodyInReplyToMatch(envelope.body, filters.inReplyTo)) return false;
    if (filters.job !== undefined && !busBodyJobMatch(envelope.body, filters.job)) return false;
    if (fromMatch !== undefined && !fromMatch(envelope.from)) return false;
    if (excludeFromMatch !== undefined && excludeFromMatch(envelope.from)) return false;
    if (filters.priority !== undefined && envelope.priority !== filters.priority) return false;
    if (filters.bodyKind !== undefined && busBodyKind(envelope.body) !== filters.bodyKind) return false;
    if (filters.result !== undefined && busBodyResultOutcome(envelope.body) !== filters.result) return false;
    if (filters.thread !== undefined && busBodyThread(envelope.body) !== filters.thread) return false;
    if (filters.key !== undefined && !busBodyClaimKeyMatch(envelope.body, filters.key)) return false;
    if (filters.repo !== undefined && (repoKey === undefined || !busBodyRepoMatch(envelope.body, repoKey))) return false;
    if (filters.since !== undefined && row.receivedAt < filters.since) return false;
    if (filters.before !== undefined && row.receivedAt >= filters.before) return false;
    if (containsNeedle !== undefined && !busReadContainsMatch(envelope.body, containsNeedle)) return false;
    return true;
  };
}

/**
 * Read the tolerant live snapshot every sibling bus view scans — one
 * atomic `scanBusInbox` read replaces the strict page walk, so a damaged
 * retained row is skipped and counted in `skipped` rather than failing the
 * whole reply chain the way the paged read did, while a damaged file
 * header, unsafe path or invalid clock still answers `unavailable` (or
 * `clock` on the completion recheck). Each row's `ttl` is reported as what
 * remained at the read instant — the same rewrite the paged read applied —
 * and TTL is rechecked against the finished-at clock before projection
 * exactly as before; `scannedThrough` reports the store's high-water mark —
 * the same resume bound every sibling scan consumer keeps — 0 when the
 * store could not be read at all.
 */
export function readBusThread(id: string, options: BusThreadOptions = {}, scan = scanBusInbox): BusThreadResult {
  const { liveEvidence = false, filters, limit, ...busOptions } = options;
  const rows: BusInboxReceipt[] = [];
  let scannedThrough = 0, complete = false, failure: string | null = null;
  let skipped: number | undefined;
  let now = 0, clockValid = false;
  try {
    now = (busOptions.now ?? Date.now)();
    if (!Number.isSafeInteger(now) || now < 0) throw new Error('clock');
    clockValid = true;
    const snapshot = scan({ ...busOptions, now: () => now });
    if (snapshot.source === 'unavailable') { failure = 'unavailable'; }
    else {
      scannedThrough = snapshot.highWater ?? 0;
      // The tolerant scan keeps the stored ttl unrewritten; the paged read
      // reported what remained at the read instant, so the same
      // remaining-ttl rule is applied per row before the finished-at
      // recheck below.
      for (const row of snapshot.rows) {
        const elapsed = Math.max(0, now - row.receivedAt);
        rows.push({ ...row, envelope: { ...row.envelope, ttl: row.envelope.ttl - elapsed } });
      }
      skipped = snapshot.skipped;
      complete = true;
    }
  } catch { failure = 'unavailable'; }
  let live: BusInboxReceipt[] = [];
  try {
    if (!clockValid) throw new Error('clock');
    const finishedAt = (busOptions.now ?? Date.now)();
    if (!Number.isSafeInteger(finishedAt) || finishedAt < 0) throw new Error('clock');
    const elapsed = Math.max(0, finishedAt - now);
    live = rows.filter(row => row.envelope.ttl > elapsed).map(row => ({
      ...row, envelope: { ...row.envelope, ttl: row.envelope.ttl - elapsed },
    }));
  } catch { complete = false; failure = 'clock'; }
  const projected = projectBusThread(live, id);
  // rootFound reports the unfiltered chain: a live root whose every member a
  // read filter excludes is still a found thread — an empty `messages` under
  // filters is an honest no-match, never a proven miss.
  const rootFound = projected.length > 0;
  const match = filters === undefined ? undefined : busThreadRowFilter(filters, busOptions);
  const matchedRows: BusThreadMessage[] = match === undefined ? projected : projected.filter(match);
  // --limit keeps the first rows of the filtered cursor order and reports
  // the honest-truncation pair beside them — matched the filtered total
  // before the slice, omitted the members beyond the shown page — so a
  // capped read never passes a truncated slice off as the whole chain.
  // Math.max guards the negative-slice case; callers already reject it.
  const messages: BusThreadMessage[] = limit === undefined ? matchedRows
    : matchedRows.slice(0, Math.max(0, limit));
  // The evidence reads run against the same frozen instant the TTL recheck
  // used, so lease liveness and feed state describe the read's own snapshot.
  // They annotate the shown page only: a member the limit hid never costs
  // the hold-store, feed or registry reads the evidence makes.
  if (liveEvidence && messages.length > 0) {
    annotateLiveEvidence(messages, { ...busOptions, now: () => now });
    annotateThreadSenders(messages, busOptions);
  }
  return { schema: 'fleet.bus-thread.v1', requestedId: id, rootFound,
    messages, total: projected.length, scannedThrough, complete, sourceFailure: failure,
    ...(skipped === undefined ? {} : { skipped }),
    ...(limit === undefined ? {} : { matched: matchedRows.length, omitted: matchedRows.length - messages.length }) };
}
