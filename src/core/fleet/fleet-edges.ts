import { scanBusInbox, type BusInboxOptions, type BusInboxReceipt } from './bus-inbox.js';
import { groupAddressTopicOf, isGroupPresenceBody } from './bus-group.js';
import { agentChannelNameSchema, agentRefAddressMatcher, readAgentRegistry } from '../agents/bus-identity.js';
import { AGENT_MESSAGE_KINDS, classify, parseSince, type AgentMessageKind } from './agent-messages.js';
import { busBodyJobMatch, busReadContains, busReadContainsMatch } from '../agents/bus-unified.js';
import { busBodyClaimKeyMatch, busBodyKind, busBodyRepoMatch, busBodyResultOutcome, busBodyThread, parseClaimKey, WORK_RESULT_OUTCOMES, type WorkResultOutcome } from '../agents/bus-v2-schema.js';
import { busWorkFeedRepoKey } from '../agents/bus-work-feed-read.js';
import { BUS_PRIORITIES, type BusPriority } from './bus-envelope.js';
import { sanitizePublicJson } from '../util/public-json.js';

export interface FleetEdgeEndpoint { address: string; provider: string | null }
export interface FleetEdge { from: FleetEdgeEndpoint; to: FleetEdgeEndpoint; messages: number; messagesLastHour: number; lastAt: number }
export interface FleetEdges {
  schema: 'fleet.edges.v1';
  source: 'available' | 'missing' | 'unavailable';
  edges: FleetEdge[] | null;
  /** Agent-to-agent receipts every filter kept — the traffic the edges
   * aggregate; null when `edges` is null (the store could not be read —
   * unknown, never an invented count). */
  messages: number | null;
  /** Damaged retained rows the tolerant scan dropped; 0 when the store
   * could not be read (the read failed wholesale, `source` says so). */
  skipped: number;
}

/**
 * Address predicates over one envelope routing label, resolved by the read —
 * the same `agentRefAddressMatcher` contract every bus read's sender filter
 * applies. `projectFleetEdges` stays pure: it never reads the registry, so a
 * caller that wants identity-label matching resolves the predicates first.
 */
export interface FleetEdgeAddressFilter {
  /** Keep only receipts whose `from` label the predicate accepts. */
  from?: (value: string) => boolean;
  /** Keep only receipts whose `to` label the predicate accepts. */
  to?: (value: string) => boolean;
  /**
   * The `--with` peer side of the named exchange: the predicate matches the
   * receipt's `from` label against the peer's registered labels, and a
   * receipt lists under it only when its `to` label also satisfies the `to`
   * predicate — `with` requires `to`, so the shared parsers refuse the bare
   * form and a direct caller passing this without `to` gets an honest empty
   * match, never a widened one. The peer→`to` direction is the same pairwise
   * rule `fleet bus-follow --with` and `fleet bus-hops --with` apply.
   */
  withPeer?: (value: string) => boolean;
  /**
   * Keep only receipts whose `from` label the predicate rejects — the
   * `--exclude-from` sender-exclusion rule every bus read applies under the
   * same identity-label resolution `from` takes, inverted: a sender both
   * included and excluded matches nothing.
   */
  excludeFrom?: (value: string) => boolean;
}

/**
 * The group-room narrowing every bus read's `--channel`/`--topic` pair
 * applies, over the raw `to` routing label — no identity resolution, so the
 * projection takes the literals directly. `channel` keeps only envelopes
 * addressed to `group:<channel>:*` — the room's whole traffic under every
 * topic — the same raw `to`-prefix rule `phm messages --channel`,
 * `agents bus inbox --channel` and `channel read --channel` match;
 * `topic` keeps only envelopes whose `to` parses to that exact topic
 * component through the shared `groupAddressTopicOf` — the same match
 * `work feed --topic`, `work next --topic`, `inbox --topic`,
 * `channel read --topic` and `comms bus next --topic` apply — composing
 * with `channel` into one room AND one topic while an agent address, a
 * bare `group:<room>` or a malformed topic never matches. A `group.presence`
 * heartbeat still drops out under `agentToAgent` either way: the room
 * filter narrows which receipts count, never what counts as mail.
 */
export interface FleetEdgeRoomFilter {
  /** Room name whose `group:<channel>:*` traffic is kept; every topic. */
  channel?: string;
  /** Exact topic component a well-formed `group:<room>:<topic>` `to` must carry. */
  topic?: string;
}

/**
 * The shared row-slice filters every bus read applies before its projection —
 * the same bounds `phm messages`, `agents bus inbox`, `comms bus read|watch`,
 * `fleet bus-follow` and the work feed enforce on their rows, applied to the
 * receipts before they aggregate into links. An edge is an aggregate, never
 * one receipt, so the per-envelope filters (`id`, `inReplyTo`) stay out: no
 * row-level predicate can keep "the link envelope X rode" without collapsing
 * the projection to that one message, which `agents bus show` already serves.
 */
export interface FleetEdgeSlice {
  /** Keep only receipts received at or after this epoch-ms cutoff — the same
   * inclusive `receivedAt >= since` bound every bus read's `--since` applies. */
  since?: number;
  /** Keep only receipts received strictly before this epoch-ms cutoff — the
   * same exclusive `receivedAt < before` bound every bus read's `--before`
   * applies, composing with `since` into one `[since, before)` window and
   * with `windowMinutes` into the intersection of both bounds. */
  before?: number;
  /** Keep only receipts stamped with this exact P0..P3 band — the envelope's
   * own priority, the same match every bus read's `--priority` applies. */
  priority?: BusPriority;
  /** Keep only receipts `classify` files under this agent-message kind — the
   * same classified-kind match `phm messages --kind` applies, so "which
   * links carried handoff traffic" reads the same vocabulary the timeline
   * projection reports. */
  kind?: AgentMessageKind;
  /** Keep only receipts whose body names this job — the same
   * `busBodyJobMatch` rule every bus read's `--job` applies (a feed-citing
   * `jobId`, a `worker-handoff` `taskId` or a `job:<id>` thread label), so
   * "which agents exchanged traffic about job X" is one filtered read. */
  job?: string;
  /** Keep only receipts whose scrubbed one-line summary carries this needle
   * as a case-insensitive substring — the same `busReadContainsMatch` rule
   * every bus read's `--contains` applies over the rendered summary, never
   * the raw body, so a secret-shaped value stays unfindable. The projection
   * normalizes the needle (lowercase, whitespace collapsed) the same way
   * `matchAgentMessages` does, so callers pass the user's text, not a
   * pre-lowercased form. */
  contains?: string;
  /** Keep only `note`/`context` bodies carrying this exact v2 thread label —
   * the same `busBodyThread` match every bus read's `--thread` applies; every
   * other body kind never matches. */
  thread?: string;
  /** Keep only bodies carrying this exact kind discriminator — the same
   * `busBodyKind` own-field match every bus read's `--body-kind` applies,
   * matched exactly and case-sensitively; a body carrying no discriminator
   * never matches. */
  bodyKind?: string;
  /** Keep only `work.result` bodies whose own outcome strictly equals this
   * code — the same `busBodyResultOutcome` own-field match and
   * `WORK_RESULT_OUTCOMES` vocabulary every bus read's `--result` applies;
   * every other body kind and a result carrying no outcome never matches. */
  result?: WorkResultOutcome;
  /** Keep only receipts whose body declares a claim key overlapping this
   * v2 claim key — the same `busBodyClaimKeyMatch`/`claimKeysOverlap`
   * verdict `claim list --key`, `work statuses --key`, `work feed --key`,
   * `agents bus inbox --key` and claim acquire apply: a `work.post` body's
   * `claimKeys` entry or a `work.claim`/`work.release`/`work.result`
   * body's own `claimKey`, every other body kind and a body declaring no
   * key never matching — decided on the raw body before projection like
   * the other row-level filters, so "which agents exchange traffic under
   * this claim scope" is one filtered read of the whole link projection. */
  key?: string;
  /** Keep only receipts whose body provably scopes to this one repo — the
   * normalized lowercase `owner/name` key `busWorkFeedRepoKey` returns, the
   * same `busBodyRepoMatch` verdict and normalization every other bus
   * read's `--repo` applies: a `work.post` body's own `repo` slug equal
   * case-insensitively, or any claim key the body declares repo-scoped to
   * it (`repo:`/`path:`/`pr:` — a `queue:` key names no repo), every other
   * body kind and a body naming no repo never matching, so "which agents
   * exchange traffic about this repo" is one filtered read of the whole
   * link projection. */
  repo?: string;
}

export interface FleetEdgesOptions extends BusInboxOptions {
  /** Trailing window in minutes; same 1..1440 bound `projectFleetEdges` enforces. */
  windowMinutes?: number;
  /**
   * Agent ref (`--from`) whose identity labels narrow the sender side: the
   * literal ref plus every label of the identity it resolves to through the
   * registry beside the bus store. An unresolvable ref or unreadable registry
   * keeps exact-label matching, so unknown identity state never widens the
   * filter — the same rule `agents bus inbox --from` applies.
   */
  from?: string;
  /**
   * Agent ref (`--to`) whose identity labels narrow the recipient side under
   * the same identity-label rule `from` applies, so "who reaches me" and
   * "who do I reach" are one filtered read each.
   */
  to?: string;
  /**
   * Peer ref (`--with`) binding the `--to` recipient's exchange — requires
   * `to`, the same pairwise rule `fleet bus-follow --with` and
   * `fleet bus-hops --with` apply: a receipt lists only when its `to` label
   * satisfies the `to` ref's identity labels and its `from` label the peer's
   * registered labels, either endpoint resolved through the same
   * `agentRefAddressMatcher` rule with exact-label fallback on an
   * unresolvable ref or unreadable registry, so unknown identity state never
   * widens. With no `to` there is no addressed recipient for the pairwise
   * rule to bind — the parsers refuse the bare form and `readFleetEdges`
   * throws rather than silently widening or emptying the read.
   */
  with?: string;
  /**
   * Agent ref (`--exclude-from`) whose identity labels drop the sender side —
   * the same identity-label rule `from` applies, inverted, so "every link
   * except the ones X sent" is one filtered read and a sender both included
   * and excluded matches nothing.
   */
  excludeFrom?: string;
  /**
   * Bus channel name (`--channel`) keeping only receipts addressed to
   * `group:<channel>:*` — the same strict channel-name grammar and raw
   * `to`-prefix rule every other bus read's `--channel` applies.
   */
  channel?: string;
  /**
   * Group topic (`--topic`) keeping only receipts whose `to` parses to that
   * topic through `groupAddressTopicOf` — the same strict name grammar and
   * match every other bus read's `--topic` applies; composes with `channel`.
   */
  topic?: string;
  /**
   * The shared row-slice fields (`--since`/`--before`/`--priority`/`--kind`/
   * `--job`/`--thread`/`--body-kind`/`--result`/`--key`/`--repo`/`--contains`) flattened onto
   * the options — each narrows the
   * receipt set before aggregation under the same rule its bus-read sibling
   * applies, composing conjunctively with `windowMinutes`, `from`/`to` and
   * `channel`/`topic`. See `FleetEdgeSlice` for each field's bound.
   */
  since?: number;
  before?: number;
  priority?: BusPriority;
  kind?: AgentMessageKind;
  job?: string;
  contains?: string;
  thread?: string;
  bodyKind?: string;
  result?: WorkResultOutcome;
  key?: string;
  repo?: string;
}

/** The transport dead-letter sink (docs/AGENT-BUS.md "Dead letters"): the
 * router files delivery-failure notices under this address; they are reports
 * with their own transport read, never mail between agents. Kept a literal:
 * the shared constant lives in bus-transport-file, whose import would pull
 * the transport router into this read projection's closure. */
const BUS_DEAD_LETTER_ADDRESS = 'bus.dead-letter';

/** The fleet system actor (`from:'fleet'`): the bus mirror and the fleet-ops
 * notices — `fleet-event` feed echoes, the waste/meter incidents and the
 * reset-release notice — all broadcast under it to `all`. Those envelopes are
 * system notices with their own reads (the general bus reads, `node-bus-notices`
 * for P0/P1 and the `agents bus status` fleet-ops sections), never mail one
 * agent wrote to another. Kept a literal: the notice modules each spell the
 * actor inline, and importing one would pull a notifier into this read
 * projection's closure. */
const FLEET_SYSTEM_ACTOR = 'fleet';

/** One agent wrote to another: not a note to self, a broadcast to `leaders`, a
 * fleet system notice, a person, an outside channel, a dead-letter notice or a
 * presence observation (system traffic with its own read, never a message
 * slot). */
export const agentToAgent = (envelope: BusInboxReceipt['envelope']): boolean =>
  !(envelope.from === envelope.to || envelope.to === 'leaders' || envelope.to === BUS_DEAD_LETTER_ADDRESS ||
    envelope.from === FLEET_SYSTEM_ACTOR ||
    envelope.sender?.human || envelope.external || isGroupPresenceBody(envelope.body));

/** `classify` reads the body as a record; a non-object body classifies as null like every bus read's summary does. */
const edgeBodyRecord = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;

/** The edges aggregate plus the matched-traffic count `fleet.edges.v1`
 * reports: `messages` counts the agent-to-agent receipts every filter kept —
 * exactly the rows the edge `messages` fields sum to — so the read can state
 * how much traffic fed the links instead of implying it. */
export interface FleetEdgesAggregate {
  edges: FleetEdge[];
  messages: number;
}

/** Routing labels are claims, not authenticated identities. Never expose message bodies. */
export function projectFleetEdgesAggregate(rows: BusInboxReceipt[], now = Date.now(), windowMinutes?: number,
  addressFilter?: FleetEdgeAddressFilter, roomFilter?: FleetEdgeRoomFilter, slice?: FleetEdgeSlice): FleetEdgesAggregate {
  if (windowMinutes !== undefined) {
    if (!Number.isInteger(windowMinutes) || windowMinutes < 1 || windowMinutes > 1440) throw new Error('Minutes must be 1..1440');
    rows = rows.filter(row => row.receivedAt > now - windowMinutes * 60_000 && row.receivedAt <= now);
  }
  // The address filter narrows the receipt set before provider inference and
  // aggregation, the same row-level bound the window applies: the projection
  // then answers "links inside the matching traffic" self-consistently.
  if (addressFilter !== undefined) {
    rows = rows.filter(({ envelope }) =>
      (addressFilter.from === undefined || addressFilter.from(envelope.from)) &&
      (addressFilter.to === undefined || addressFilter.to(envelope.to)) &&
      (addressFilter.withPeer === undefined ||
        (addressFilter.to !== undefined && addressFilter.to(envelope.to) && addressFilter.withPeer(envelope.from))) &&
      (addressFilter.excludeFrom === undefined || !addressFilter.excludeFrom(envelope.from)));
  }
  // The room filter is the same row-level bound on the raw `to` label: a
  // channel keeps the room's traffic under every topic, a topic keeps one
  // room's one topic, and the two compose into one room AND one topic.
  if (roomFilter !== undefined) {
    const channelPrefix = roomFilter.channel === undefined ? undefined : `group:${roomFilter.channel}:`;
    rows = rows.filter(({ envelope }) =>
      (channelPrefix === undefined || envelope.to.startsWith(channelPrefix)) &&
      (roomFilter.topic === undefined || groupAddressTopicOf(envelope.to) === roomFilter.topic));
  }
  // The shared slice filters are the same row-level bound the window, address
  // and room filters apply: a receipt that cannot satisfy them never reaches
  // the aggregation, so every edge count, lastAt and provider inference
  // describes only the matching traffic — the self-consistent bound the
  // window already keeps, never a post-hoc relabel.
  if (slice !== undefined) {
    // --contains is a case-insensitive substring over the scrubbed one-line
    // summary; the needle normalizes the same way matchAgentMessages does —
    // lowercase, whitespace collapsed — so a direct readFleetEdges caller
    // gets the same match the parsers' busReadContains normalization gives.
    const containsNeedle = slice.contains === undefined ? undefined
      : slice.contains.toLowerCase().replace(/\s+/g, ' ').trim();
    rows = rows.filter(({ envelope, receivedAt }) =>
      (slice.since === undefined || receivedAt >= slice.since) &&
      (slice.before === undefined || receivedAt < slice.before) &&
      (slice.priority === undefined || envelope.priority === slice.priority) &&
      (slice.kind === undefined || classify(envelope, edgeBodyRecord(envelope.body)) === slice.kind) &&
      (slice.job === undefined || busBodyJobMatch(envelope.body, slice.job)) &&
      (slice.thread === undefined || busBodyThread(envelope.body) === slice.thread) &&
      (slice.bodyKind === undefined || busBodyKind(envelope.body) === slice.bodyKind) &&
      (slice.result === undefined || busBodyResultOutcome(envelope.body) === slice.result) &&
      (slice.key === undefined || busBodyClaimKeyMatch(envelope.body, slice.key)) &&
      (slice.repo === undefined || busBodyRepoMatch(envelope.body, slice.repo)) &&
      (containsNeedle === undefined || containsNeedle === '' || busReadContainsMatch(envelope.body, containsNeedle)));
  }
  const edges = new Map<string, FleetEdge>();
  const providers = new Map<string, Set<string>>();
  for (const { envelope } of rows) {
    if (!envelope.sender?.vendor || envelope.sender.agent_id !== envelope.from || envelope.sender.human || envelope.external) continue;
    const names = providers.get(envelope.from) ?? new Set<string>();
    names.add(envelope.sender.vendor); providers.set(envelope.from, names);
  }
  const providerFor = (address: string) => { const names = providers.get(address); return names?.size === 1 ? [...names][0]! : null; };
  let messages = 0;
  for (const { envelope, receivedAt } of rows) {
    if (!agentToAgent(envelope)) continue;
    messages++;
    const provider = providerFor(envelope.from);
    const key = JSON.stringify([envelope.from, envelope.to, provider]);
    const edge = edges.get(key);
    const recent = receivedAt > now - 3_600_000 && receivedAt <= now;
    if (edge) { edge.messages++; if (recent) edge.messagesLastHour++; edge.lastAt = Math.max(edge.lastAt, receivedAt); }
    else edges.set(key, { from: { address: envelope.from, provider }, to: { address: envelope.to, provider: providerFor(envelope.to) }, messages: 1, messagesLastHour: recent ? 1 : 0, lastAt: receivedAt });
  }
  return { edges: [...edges.values()].sort((a, b) => b.lastAt - a.lastAt || a.from.address.localeCompare(b.from.address)), messages };
}

/** The links alone — `projectFleetEdgesAggregate` without the matched count,
 * for callers (the map panes, the org reads) that want only the edges. */
export function projectFleetEdges(rows: BusInboxReceipt[], now = Date.now(), windowMinutes?: number,
  addressFilter?: FleetEdgeAddressFilter, roomFilter?: FleetEdgeRoomFilter, slice?: FleetEdgeSlice): FleetEdge[] {
  return projectFleetEdgesAggregate(rows, now, windowMinutes, addressFilter, roomFilter, slice).edges;
}

/**
 * Resolve the `from`/`to` refs to address predicates with one registry read —
 * the same `agentRefAddressMatcher` rule every bus read's sender filter
 * applies, so a ref naming one identity also matches the handle, `agent:`
 * address, stable id and aliases its other labels prove. An unreadable
 * registry or a ref resolving to no identity keeps exact-label matching:
 * unknown identity state never widens the filter. Undefined when no ref is
 * set, so an unfiltered read never touches the registry.
 */
function fleetEdgeAddressFilter(options: FleetEdgesOptions): FleetEdgeAddressFilter | undefined {
  if (options.from === undefined && options.to === undefined && options.with === undefined && options.excludeFrom === undefined) return undefined;
  const read = readAgentRegistry({ root: options.root });
  const registry = read.status === 'ok' ? read.registry : undefined;
  return {
    ...(options.from === undefined ? {} : { from: agentRefAddressMatcher(options.from, registry) }),
    ...(options.to === undefined ? {} : { to: agentRefAddressMatcher(options.to, registry) }),
    ...(options.with === undefined ? {} : { withPeer: agentRefAddressMatcher(options.with, registry) }),
    ...(options.excludeFrom === undefined ? {} : { excludeFrom: agentRefAddressMatcher(options.excludeFrom, registry) }),
  };
}

/** The query keys the edges link read accepts — the same filters the
 * `phm fleet edges` flags and the `fleet_agent_edges` MCP arguments carry:
 * the window, the endpoint and room narrows, and the shared row-slice
 * vocabulary (`since`/`before`/`priority`/`kind`/`job`/`thread`/`bodyKind`/
 * `result`/`key`/`repo`/`contains`) every other bus read applies before its projection. */
export const FLEET_EDGES_QUERY_PARAMS = ['windowMinutes', 'from', 'to', 'with', 'excludeFrom', 'channel', 'topic',
  'since', 'before', 'priority', 'kind', 'job', 'contains', 'thread', 'bodyKind', 'result', 'key', 'repo'] as const;

/** String-valued query input — one entry per `FLEET_EDGES_QUERY_PARAMS` key. */
export interface FleetEdgesQueryInput {
  windowMinutes?: string;
  from?: string;
  to?: string;
  with?: string;
  excludeFrom?: string;
  channel?: string;
  topic?: string;
  /** `15m`, `2h`, `1d`, epoch ms or an ISO time — the shared parseSince grammar. */
  since?: string;
  before?: string;
  priority?: string;
  kind?: string;
  job?: string;
  contains?: string;
  thread?: string;
  bodyKind?: string;
  result?: string;
  key?: string;
  repo?: string;
}

export type FleetEdgesQuery =
  | { ok: true; options: FleetEdgesOptions }
  | { ok: false; error: string };

/** Printable ASCII routing labels, the same bound the edges CLIs' --from/--to enforce. */
const EDGE_QUERY_LABEL = /^[\x21-\x7e]{1,128}(?![\s\S])/;

/**
 * Validate one edges query into the `FleetEdgesOptions` the read applies —
 * the same value rules `phm fleet edges` enforces on its flags and
 * `fleet_agent_edges` re-validates on every call: `windowMinutes` is a whole
 * number of minutes inside the projection's own 1..1440 bound, `from`,
 * `to` and `with` stay printable routing labels (`with` additionally
 * requires `to`, the pairwise exchange rule's addressed recipient),
 * `channel`/`topic` take the strict
 * channel-name grammar every other bus read's room filters enforce, and the
 * row-slice fields take the same rules their bus-read siblings apply —
 * `since`/`before` resolve through the shared `parseSince` grammar (anchored
 * on `now` once per read), `priority` stays an exact P0..P3 member, `kind`
 * lowercases into the classified-kind enum, `job` takes the printable job
 * label and `contains` the bounded needle `busReadContains` normalizes, and
 * `key` takes the v2 claim-key grammar `parseClaimKey` owns — wider than the
 * printable-label bound, since a `path:` glob may run to 256 chars and carry
 * spaces — and `repo` takes the owner/name slug grammar
 * `busWorkFeedRepoKey` normalizes, the same rule every other bus read's
 * repo filter validates. A malformed value is a usage error, never a
 * silently empty edge list.
 */
export function parseFleetEdgesQuery(input: FleetEdgesQueryInput, now = Date.now()): FleetEdgesQuery {
  const options: FleetEdgesOptions = {};
  if (input.windowMinutes !== undefined) {
    if (!/^[0-9]+$/.test(input.windowMinutes)) {
      return { ok: false, error: 'windowMinutes takes an integer from 1 to 1440.' };
    }
    const minutes = Number(input.windowMinutes);
    if (!Number.isSafeInteger(minutes) || minutes < 1 || minutes > 1440) {
      return { ok: false, error: 'windowMinutes takes an integer from 1 to 1440.' };
    }
    options.windowMinutes = minutes;
  }
  for (const key of ['from', 'to', 'with', 'excludeFrom'] as const) {
    const value = input[key];
    if (value === undefined) continue;
    if (!EDGE_QUERY_LABEL.test(value)) {
      return { ok: false, error: `${key} takes a printable routing label of 1-128 characters.` };
    }
    options[key] = value;
  }
  // `with` binds the `to` recipient's links to one peer's exchange — the same
  // pairwise rule `fleet bus-follow --with` and `fleet bus-hops --with`
  // apply; with no `to` there is no addressed recipient for the pairwise
  // rule to name, so the combination is refused, never a widened or
  // silently emptied read.
  if (options.with !== undefined && options.to === undefined) {
    return { ok: false, error: 'with requires to: without an addressed recipient there is no exchange for the pairwise rule to bind.' };
  }
  for (const key of ['channel', 'topic'] as const) {
    const value = input[key];
    if (value === undefined) continue;
    if (!agentChannelNameSchema.safeParse(value).success) {
      return { ok: false, error: `${key} takes a bus channel name (a-z, 0-9, _ -; 1-32 chars).` };
    }
    options[key] = value;
  }
  for (const key of ['since', 'before'] as const) {
    const value = input[key];
    if (value === undefined) continue;
    const resolved = parseSince(value, now);
    if (resolved === null) {
      return { ok: false, error: `${key} takes 15m, 2h, 1d, epoch ms or an ISO time.` };
    }
    options[key] = resolved;
  }
  if (input.priority !== undefined) {
    if (!(BUS_PRIORITIES as readonly string[]).includes(input.priority)) {
      return { ok: false, error: 'priority takes P0, P1, P2 or P3.' };
    }
    options.priority = input.priority as BusPriority;
  }
  if (input.kind !== undefined) {
    const kind = input.kind.toLowerCase();
    if (!(AGENT_MESSAGE_KINDS as readonly string[]).includes(kind)) {
      return { ok: false, error: `kind takes one of ${AGENT_MESSAGE_KINDS.join(', ')}.` };
    }
    options.kind = kind as AgentMessageKind;
  }
  for (const key of ['job', 'thread', 'bodyKind'] as const) {
    const value = input[key];
    if (value === undefined) continue;
    if (!EDGE_QUERY_LABEL.test(value)) {
      return { ok: false, error: `${key} takes a printable label of 1-128 characters.` };
    }
    options[key] = value;
  }
  if (input.result !== undefined) {
    if (!(WORK_RESULT_OUTCOMES as readonly string[]).includes(input.result)) {
      return { ok: false, error: `result takes one of ${WORK_RESULT_OUTCOMES.join(', ')}.` };
    }
    options.result = input.result as WorkResultOutcome;
  }
  if (input.key !== undefined) {
    // The same claim-key grammar `claim list --key`, `work statuses --key`,
    // `work feed --key` and every other bus read's key filter validate —
    // wider than the printable-label bound the label keys share, since a
    // path: glob may run to 256 chars and carry spaces. A malformed key is
    // a usage error, never a silently widened or emptied read.
    if (parseClaimKey(input.key) === undefined) {
      return { ok: false, error: 'key takes a v2 claim key (repo:, path:, queue: or pr:).' };
    }
    options.key = input.key;
  }
  if (input.repo !== undefined) {
    // The same owner/name slug grammar every other bus read's repo filter
    // validates — `busWorkFeedRepoKey` owns the normalization and stores
    // the lowercase key `busBodyRepoMatch` compares under; a value outside
    // the slug grammar is a usage error, never a silently widened match.
    const repo = busWorkFeedRepoKey(input.repo);
    if (repo === undefined) {
      return { ok: false, error: 'repo takes an owner/name repo slug.' };
    }
    options.repo = repo;
  }
  if (input.contains !== undefined) {
    const needle = busReadContains(input.contains);
    if (needle === null) {
      return { ok: false, error: 'contains takes a non-empty search text of at most 512 characters.' };
    }
    if (needle !== undefined) options.contains = needle;
  }
  return { ok: true, options };
}

export function readFleetEdges(options: FleetEdgesOptions = {}): FleetEdges {
  // parseFleetEdgesQuery refuses `with` without `to` before any store is
  // touched; a direct caller gets the same refusal here rather than a read
  // that silently widened or emptied.
  if (options.with !== undefined && options.to === undefined) {
    throw new RangeError('Fleet edges --with requires --to: without an addressed recipient there is no exchange for the pairwise rule to bind.');
  }
  // One frozen clock gates the scan's TTL filter and the projection's windows —
  // the same bound the paged read kept per page, now a single tolerant pass.
  let now = NaN;
  try { now = (options.now ?? Date.now)(); } catch { /* an invalid clock reads unavailable below */ }
  const scan = scanBusInbox({ root: options.root, now: () => now });
  if (scan.source !== 'available') {
    return { schema: 'fleet.edges.v1', source: scan.source, edges: null, messages: null, skipped: scan.skipped };
  }
  const addressFilter = fleetEdgeAddressFilter(options);
  const roomFilter: FleetEdgeRoomFilter | undefined =
    options.channel === undefined && options.topic === undefined ? undefined
      : { ...(options.channel === undefined ? {} : { channel: options.channel }),
          ...(options.topic === undefined ? {} : { topic: options.topic }) };
  const slice: FleetEdgeSlice | undefined =
    options.since === undefined && options.before === undefined && options.priority === undefined &&
    options.kind === undefined && options.job === undefined && options.contains === undefined &&
    options.thread === undefined && options.bodyKind === undefined && options.result === undefined &&
    options.key === undefined && options.repo === undefined ? undefined
      : { ...(options.since === undefined ? {} : { since: options.since }),
          ...(options.before === undefined ? {} : { before: options.before }),
          ...(options.priority === undefined ? {} : { priority: options.priority }),
          ...(options.kind === undefined ? {} : { kind: options.kind }),
          ...(options.job === undefined ? {} : { job: options.job }),
          ...(options.contains === undefined ? {} : { contains: options.contains }),
          ...(options.thread === undefined ? {} : { thread: options.thread }),
          ...(options.bodyKind === undefined ? {} : { bodyKind: options.bodyKind }),
          ...(options.result === undefined ? {} : { result: options.result }),
          ...(options.key === undefined ? {} : { key: options.key }),
          ...(options.repo === undefined ? {} : { repo: options.repo }) };
  const { edges, messages } = projectFleetEdgesAggregate(scan.rows, now, options.windowMinutes, addressFilter, roomFilter, slice);
  return { schema: 'fleet.edges.v1', source: 'available', edges, messages, skipped: scan.skipped };
}

/**
 * The human read's lines for one `fleet.edges.v1` result — one
 * `<from> → <to>: <messages>` row per link with each routing address
 * passed through the same public-JSON scrub the JSON surface applies,
 * the honest `No live agent messages.` empty state, the
 * `Agent message links unknown.` verdict a missing or unreadable store
 * answers (its `edges`/`messages` stay null — unknown, never an invented
 * empty list) and the damaged-record note `skipped` carries. Shared by
 * `phm fleet edges` text output and the `--frame <cli>` block both
 * `phm fleet edges` and `ashlr agents edges` print, so the framed block
 * and the plain read can never disagree about what the links are.
 */
export function formatFleetEdgesLines(result: FleetEdges): string[] {
  if (result.edges === null) return ['Agent message links unknown.'];
  return [
    ...result.edges.map(edge =>
      `${String(sanitizePublicJson(edge.from.address))} → ${String(sanitizePublicJson(edge.to.address))}: ${edge.messages}`),
    ...(result.edges.length === 0 ? ['No live agent messages.'] : []),
    ...(result.skipped > 0 ? [`Skipped ${result.skipped} damaged bus record${result.skipped === 1 ? '' : 's'}.`] : []),
  ];
}
