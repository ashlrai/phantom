/**
 * Post-admission read filters for `phm agentnet peers read`. Admission —
 * which envelopes a callsign may see — is decided entirely inside
 * `readPeerInbox` from the private coordination ledger and dispatch journal;
 * these filters only narrow the admitted page a session already receives, so
 * they grant no authority and can never widen what the session proves. Sender
 * and recipient labels match verbatim: callsigns and mapped topics are peer
 * labels, not bus registry identities, so nothing resolves through the agent
 * registry the way the local bus reads' `--from` does. The page cursor still
 * advances over every scanned row, so a filtered read is a view of the page,
 * not a subscription — an unfiltered poll sees everything.
 */
import { busBodyJobMatch, busReadContains, busReadContainsMatch } from '../agents/bus-unified.js';
import { busBodyClaimKeyMatch, busBodyKind, busBodyRepoMatch, busBodyResultOutcome, busBodyThread,
  parseClaimKey, WORK_RESULT_OUTCOMES, type WorkResultOutcome } from '../agents/bus-v2-schema.js';
import { busWorkFeedRepoKey } from '../agents/bus-work-feed-read.js';
import { BUS_PRIORITIES, type BusEnvelope, type BusPriority } from '../fleet/bus-envelope.js';
import { parseSince } from '../fleet/agent-messages.js';

/** One admitted peer-inbox row: the durable cursor, receipt stamp and envelope. */
export interface PeerInboxMessage {
  cursor: number;
  receivedAt: number;
  envelope: BusEnvelope;
}

/** The kinds `peers send` accepts — the inner `peer.kind` a `--peer-kind`
 * filter matches; every other body kind reports null and never matches. */
export const PEER_MESSAGE_KINDS = ['task', 'review', 'handoff', 'query', 'social'] as const;
export type PeerMessageKind = typeof PEER_MESSAGE_KINDS[number];

/** The printable-label bound every bus read applies to id/label filter values. */
const LABEL = /^[\x21-\x7e]{1,128}$/;

export interface PeerInboxFilterInput {
  from?: string;
  excludeFrom?: string;
  to?: string;
  /** Peer half of the `to`↔peer exchange; requires `to` — the same
   * `with` requires `to` rule every other bus read's `--with` enforces. */
  with?: string;
  /** `15m`, `2h`, `1d`, epoch ms or an ISO time — the shared parseSince grammar. */
  since?: string;
  before?: string;
  contains?: string;
  id?: string;
  kind?: string;
  /** The shared bus reads' spelling of the same body-kind discriminator `kind` selects. */
  bodyKind?: string;
  /** One exact P0..P3 envelope band — the same match every other bus read's `--priority` applies. */
  priority?: string;
  peerKind?: string;
  thread?: string;
  /** The parent envelope id a `peer.message` payload's own `replyTo`
   * cites — the same `--reply-to` `peers send` stamps; exact own-field
   * match, never a substring. */
  replyTo?: string;
  job?: string;
  result?: string;
  /** One `owner/name` repo slug — the shared `busWorkFeedRepoKey`
   * normalization every other bus read's `--repo` applies. */
  repo?: string;
  /** One v2 claim key (`repo:`/`path:`/`queue:`/`pr:`) — the shared
   * `parseClaimKey` grammar every other bus read's `--key` enforces,
   * wider than the printable label bound since path globs carry spaces. */
  key?: string;
}

export interface PeerInboxFilters {
  from?: string;
  excludeFrom?: string;
  to?: string;
  /** Peer half of the `to`↔peer exchange, verbatim like every label here;
   * present only beside `to` — the parser refuses the pair otherwise. */
  with?: string;
  /** Inclusive lower bound on `receivedAt`, epoch ms. */
  since?: number;
  /** Exclusive upper bound on `receivedAt`, epoch ms. */
  before?: number;
  /** Normalized case-insensitive needle matched against the shared body summary. */
  contains?: string;
  id?: string;
  /** Exact `busBodyKind` discriminator: `peer.message`, `work.post`, `work.status`, `work.result`, … */
  kind?: string;
  /** Exact envelope `priority` band; every admitted envelope carries the required field. */
  priority?: BusPriority;
  /** Exact inner kind of a `peer.message` body only. */
  peerKind?: PeerMessageKind;
  /** The conversation label a `peer.message` payload or note/context body carries. */
  thread?: string;
  /** Exact `peer.replyTo` citation on `peer.message` bodies only. */
  replyTo?: string;
  job?: string;
  result?: WorkResultOutcome;
  /** The normalized lowercase `owner/name` key `busBodyRepoMatch` scopes bodies to. */
  repo?: string;
  /** The validated claim key `busBodyClaimKeyMatch` overlaps declared body keys against. */
  key?: string;
}

export type PeerInboxQuery = { ok: true; filters: PeerInboxFilters } | { ok: false };

/** Label validation shared by the verbatim-match fields: absent stays absent,
 * a value outside the printable bound is a usage error (`null`), never a
 * silently empty page. */
function label(value: string | undefined): string | null | undefined {
  if (value === undefined) return undefined;
  return LABEL.test(value) ? value : null;
}

/** Shared validation for the CLI flags; `now` anchors the relative time grammar once per read. */
export function parsePeerInboxFilters(input: PeerInboxFilterInput, now = Date.now()): PeerInboxQuery {
  const filters: PeerInboxFilters = {};
  for (const key of ['from', 'excludeFrom', 'to', 'with', 'id', 'kind', 'thread', 'replyTo', 'job'] as const) {
    const value = label(input[key]);
    if (value === null) return { ok: false };
    if (value !== undefined) filters[key] = value;
  }
  // `with` names the peer half of the `to`↔peer exchange; with no `to`
  // there is no second endpoint for the pairwise rule to bind, so the
  // combination is a usage error — the same `with` requires `to` rule
  // `fleet bus-follow`, `phm bus inbox` and the work-board read enforce.
  if (filters.with !== undefined && filters.to === undefined) return { ok: false };
  // `--body-kind` is the shared bus reads' spelling of the same
  // body-kind discriminator `--kind` selects here; both may appear but
  // must agree — a conflict is a usage error, never a widened read.
  const bodyKind = label(input.bodyKind);
  if (bodyKind === null) return { ok: false };
  if (bodyKind !== undefined) {
    if (filters.kind !== undefined && filters.kind !== bodyKind) return { ok: false };
    filters.kind = bodyKind;
  }
  if (input.priority !== undefined) {
    // The same P0..P3 vocabulary every other bus read's --priority
    // validates, so the flag can never disagree about which bands an
    // envelope can carry.
    if (!(BUS_PRIORITIES as readonly string[]).includes(input.priority)) return { ok: false };
    filters.priority = input.priority as BusPriority;
  }
  if (input.peerKind !== undefined) {
    // The same closed set `peerRequestSchema` enforces on send — an unknown
    // kind is a usage error, never a silent empty page.
    if (!(PEER_MESSAGE_KINDS as readonly string[]).includes(input.peerKind)) return { ok: false };
    filters.peerKind = input.peerKind as PeerMessageKind;
  }
  if (input.result !== undefined) {
    // The same WORK_RESULT_OUTCOMES enum every other bus read's --result
    // validates, so the flag can never disagree about which codes a
    // work.result body can report.
    if (!(WORK_RESULT_OUTCOMES as readonly string[]).includes(input.result)) return { ok: false };
    filters.result = input.result as WorkResultOutcome;
  }
  if (input.repo !== undefined) {
    // The same owner/name slug grammar and lowercase normalization every
    // other bus read's --repo applies through busWorkFeedRepoKey — a value
    // outside it is a usage error, never a silently empty page.
    if (typeof input.repo !== 'string') return { ok: false };
    const repo = busWorkFeedRepoKey(input.repo);
    if (repo === undefined) return { ok: false };
    filters.repo = repo;
  }
  if (input.key !== undefined) {
    // The same claim-key grammar every other bus read's --key validates
    // through parseClaimKey — repo:/path:/queue:/pr: keys only; a value
    // outside it is a usage error, never a silently empty page.
    if (typeof input.key !== 'string' || parseClaimKey(input.key) === undefined) return { ok: false };
    filters.key = input.key;
  }
  if (input.since !== undefined) {
    const since = parseSince(input.since, now);
    if (since === null) return { ok: false };
    filters.since = since;
  }
  if (input.before !== undefined) {
    const before = parseSince(input.before, now);
    if (before === null) return { ok: false };
    filters.before = before;
  }
  const needle = busReadContains(input.contains);
  if (needle === null) return { ok: false };
  if (needle !== undefined) filters.contains = needle;
  return { ok: true, filters };
}

/** The `peer` payload record a `peer.message` body carries; every other body
 * kind — and a `peer.message` whose payload is not an object — reports null.
 * The shared extraction the `peerKind`, `thread` and `replyTo` reads apply. */
function peerMessagePayload(body: unknown): Record<string, unknown> | null {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return null;
  const record = body as Record<string, unknown>;
  if (record['kind'] !== 'peer.message') return null;
  const peer = record['peer'];
  return peer !== null && typeof peer === 'object' && !Array.isArray(peer)
    ? peer as Record<string, unknown> : null;
}

/** The conversation label a peer-inbox body carries: a `note`/`context` body's
 * v2 `thread` through the shared `busBodyThread` rule, or a `peer.message`
 * payload's own `threadId` — the label `peers send --thread` stamps. Work
 * bodies carry no thread and never match. Exported so the work-mine digest's
 * `peers` section applies the same `--thread` rule `peers read` does. */
export function peerBodyThread(body: unknown): string | null {
  const shared = busBodyThread(body);
  if (shared !== null) return shared;
  const threadId = peerMessagePayload(body)?.['threadId'];
  return typeof threadId === 'string' && threadId.length > 0 ? threadId : null;
}

/** The inner kind a `peer.message` body carries (`task`, `review`, …);
 * every other body kind reports null and never matches `--peer-kind`. */
function peerMessageKind(body: unknown): string | null {
  const kind = peerMessagePayload(body)?.['kind'];
  return typeof kind === 'string' && kind.length > 0 ? kind : null;
}

/** The parent envelope id a `peer.message` payload cites through its own
 * `replyTo` — the citation `peers send --reply-to` validated against the
 * coordination ledger and stamped on the wire. Work bodies and every other
 * kind carry no peer payload and never match `--reply-to`. */
function peerBodyReplyTo(body: unknown): string | null {
  const replyTo = peerMessagePayload(body)?.['replyTo'];
  return typeof replyTo === 'string' && replyTo.length > 0 ? replyTo : null;
}

/**
 * One admitted row against the parsed filters — every check is an exact
 * own-field or shared-projection match, the same rules the local bus reads
 * apply, so a filtered peer read can never disagree with them about what a
 * filter means. `from`/`excludeFrom`/`to` compare the envelope's own labels
 * verbatim (callsigns and mapped topics, never registry-resolved);
 * `priority` is the same exact P0..P3 band match every other bus read
 * applies; `since`/`before` compose one `[since, before)` window on
 * `receivedAt`;
 * `contains` matches the shared scrubbed body summary; `kind`, `job` and
 * `result` read the same body fields every other bus read's filters do;
 * `thread` keeps the `peer.message` payload's `threadId` or a note/context
 * body's `thread`, and `replyTo` keeps the `peer.message` payload's own
 * `replyTo` — the parent citation `peers send --reply-to` stamps — so
 * "who answered envelope X" and "what moved in thread Y" are one filtered
 * read of the admitted page. `with`+`to` is the exchange read: both legs
 * of the two-label exchange list — the same symmetric pairwise rule
 * `work mine --with`, `agents conversations --with` and the work-board
 * read share, decided on the envelope's own verbatim `to`/`from` labels
 * and consuming `to` into the pair so either direction lists. The parser
 * refuses `with` without `to`; a hand-built filter that still reaches here
 * matches nothing, never a widened page. `repo` keeps bodies that provably
 * scope to the normalized repo under the same `busBodyRepoMatch` verdict
 * every other bus read's `--repo` applies — a `work.post` body's own `repo`
 * slug equal case-insensitively, or any claim key the body declares
 * repo-scoped to it (a `repo:`, `path:` or `pr:` key; a `queue:` key names
 * no repo and never matches); a body naming no repo — peer.message,
 * note/context, work.status, work.result with no repo-scoped key — never
 * matches: unknown stays out, never a match. `key` keeps bodies whose
 * declared claim keys overlap the query under the shared
 * `claimKeysOverlap` verdict every other bus read's `--key` applies — a
 * `work.post` body's `claimKeys` entry or a `work.result`/`work.claim`/
 * `work.release` body's own `claimKey`; a `repo:` query also matches
 * declared `path:` keys in that repo, every other body kind and a body
 * declaring no key never match.
 */
export function peerInboxMessageMatches(message: PeerInboxMessage, filters: PeerInboxFilters): boolean {
  const { envelope } = message;
  if (filters.from !== undefined && envelope.from !== filters.from) return false;
  if (filters.excludeFrom !== undefined && envelope.from === filters.excludeFrom) return false;
  if (filters.with !== undefined) {
    const to = filters.to;
    const exchange = to !== undefined &&
      ((envelope.to === to && envelope.from === filters.with) ||
        (envelope.to === filters.with && envelope.from === to));
    if (!exchange) return false;
  } else if (filters.to !== undefined && envelope.to !== filters.to) return false;
  if (filters.id !== undefined && envelope.id !== filters.id) return false;
  if (filters.priority !== undefined && envelope.priority !== filters.priority) return false;
  if (filters.since !== undefined && message.receivedAt < filters.since) return false;
  if (filters.before !== undefined && message.receivedAt >= filters.before) return false;
  const body = envelope.body;
  if (filters.contains !== undefined && !busReadContainsMatch(body, filters.contains)) return false;
  if (filters.kind !== undefined && busBodyKind(body) !== filters.kind) return false;
  if (filters.peerKind !== undefined && peerMessageKind(body) !== filters.peerKind) return false;
  if (filters.thread !== undefined && peerBodyThread(body) !== filters.thread) return false;
  if (filters.replyTo !== undefined && peerBodyReplyTo(body) !== filters.replyTo) return false;
  if (filters.job !== undefined && !busBodyJobMatch(body, filters.job)) return false;
  if (filters.result !== undefined && busBodyResultOutcome(body) !== filters.result) return false;
  if (filters.repo !== undefined && !busBodyRepoMatch(body, filters.repo)) return false;
  if (filters.key !== undefined && !busBodyClaimKeyMatch(body, filters.key)) return false;
  return true;
}
