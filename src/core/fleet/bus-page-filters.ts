/**
 * The shared durable-bus page filter set. `phm comms bus read|watch`, the
 * fleet MCP `fleet_bus_inbox` read and the verse `GET /api/verse/agent-bus`
 * raw page all scan the same retained-store page (`scanBusInboxPage`, the
 * tolerant sibling of `listBusInboxAfter`); this module owns the
 * one filter shape, the one address-matcher resolution and the one row
 * predicate so those reads can never disagree about what a filter keeps.
 * Routing labels are data resolved through the agent identity registry —
 * an unresolvable ref or an unreadable registry keeps exact-label matching,
 * so unknown identity state never widens a page. `since`/`before` are
 * epoch-ms cutoffs on each receipt's `receivedAt` ([since, before) window);
 * `contains` is the normalized needle `busReadContains` returns. The limit
 * counts scanned live records before filtering: an unmatched page still
 * advances `nextCursor`, and filters never fabricate rows.
 */
import { agentChannelNameSchema, agentRefAddressMatcher, readAgentRegistry } from '../agents/bus-identity.js';
import { busBodyInReplyToMatch, busBodyJobMatch, busReadContains, busReadContainsMatch } from '../agents/bus-unified.js';
import { busBodyClaimKeyMatch, busBodyKind, busBodyRepoMatch, busBodyResultOutcome, busBodyThread, parseClaimKey, WORK_RESULT_OUTCOMES, type WorkResultOutcome } from '../agents/bus-v2-schema.js';
import { busWorkFeedRepoKey } from '../agents/bus-work-feed-read.js';
import { parseSince } from './agent-messages.js';
import { groupAddressTopicOf } from './bus-group.js';
import { BUS_INBOX_MAX_MESSAGES, BUS_INBOX_MAX_READ, scanBusInboxPage, type BusInboxPage, type BusInboxReceipt } from './bus-inbox.js';
import {
  BUS_PRIORITIES, BUS_PROTOCOL_KINDS, isTopicPattern, protocolOf, topicMatches,
  validateBusEnvelope, type BusEnvelope, type BusPriority, type BusProtocolKind,
} from './bus-envelope.js';

/** Raw address refs as the caller spelled them; each resolves to a matcher. */
export interface BusPageAddressRefs {
  /** Recipient routing label; matches every label of one registered identity. */
  to?: string;
  /** Sender routing label; matches every label of one registered identity. */
  from?: string;
  /** Sender routing label excluded under the same identity-label rule. */
  excludeFrom?: string;
  /** Peer routing label in the `to`↔peer exchange `with` names; resolves
   * through the same identity registry and requires `to` — the pairwise rule
   * `fleet bus-follow --with` applies. */
  with?: string;
}

/** The scalar and body filters every bus page read shares. */
export interface BusPageFilters {
  /** Exact envelope wire id. */
  id?: string;
  /** Exact `inReplyTo` field on object bodies. */
  inReplyTo?: string;
  /** Exact P0..P3 priority band. */
  priority?: BusPriority;
  /** Protocol-v1 body kind (task, result, review, status, question). */
  kind?: BusProtocolKind;
  /** Topic name or namespace prefix the body's protocol topic must match. */
  topic?: string;
  /** v2 thread label — matches `note`/`context` bodies only. */
  thread?: string;
  /** One job id the body must name (the shared `busBodyJobMatch` rule). */
  job?: string;
  /** One validated v2 claim key; keeps bodies whose declared claim keys
   * overlap it under `claimKeysOverlap` — the same verdict claim acquire,
   * the work feed's `--key` joins and `work statuses --key` apply. */
  key?: string;
  /** One normalized lowercase `owner/name` repo key — the value
   * `busWorkFeedRepoKey` returns; keeps bodies whose own repo slug or
   * declared repo-scoped claim keys prove that scope under
   * `busBodyRepoMatch`, the same verdict every other bus read's `--repo`
   * applies. */
  repo?: string;
  /** Room filter: keeps only envelopes addressed to `group:<channel>:*`. */
  channel?: string;
  /** Exact topic component of a well-formed group address. */
  groupTopic?: string;
  /** Exact body-kind discriminator the body must carry (the shared
   * `busBodyKind` own-field match), case-sensitive. */
  bodyKind?: string;
  /** `work.result` outcome code the `busBodyResultOutcome` own-field match reads. */
  result?: WorkResultOutcome;
  /** Epoch-ms cutoff; keeps `receivedAt >= since`. */
  since?: number;
  /** Epoch-ms cutoff; keeps `receivedAt < before` — the exclusive upper bound. */
  before?: number;
  /** Normalized `contains` needle over the scrubbed one-line summary. */
  contains?: string;
}

/** Resolved address predicates; each is present exactly when its ref is. */
export interface BusPageMatchers {
  to?: (value: string) => boolean;
  from?: (value: string) => boolean;
  excludeFrom?: (value: string) => boolean;
  /** The `to`↔`with` exchange predicate over the whole envelope — present only
   * when both refs are (`with` requires `to`); keeps a row only when its `to`
   * matches the `to` ref's labels and its `from` the `with` peer's, the same
   * pairwise rule `fleet bus-follow --with` applies. */
  with?: (envelope: BusEnvelope) => boolean;
}

/**
 * Address refs resolve once per read through the agent identity registry
 * beside the bus store: a ref naming any label of a registered identity
 * matches every label of that identity. The registry is read only when at
 * least one ref is present; an unresolvable ref or an unreadable registry
 * keeps exact-label matching, so unknown identity state never widens a page.
 */
export function busPageAddressMatchers(refs: BusPageAddressRefs, options: { root?: string } = {}): BusPageMatchers {
  const matchers: BusPageMatchers = {};
  if (refs.to === undefined && refs.from === undefined && refs.excludeFrom === undefined && refs.with === undefined) return matchers;
  const read = readAgentRegistry({ root: options.root });
  const registry = read.status === 'ok' ? read.registry : undefined;
  if (refs.to !== undefined) matchers.to = agentRefAddressMatcher(refs.to, registry);
  if (refs.from !== undefined) matchers.from = agentRefAddressMatcher(refs.from, registry);
  if (refs.excludeFrom !== undefined) matchers.excludeFrom = agentRefAddressMatcher(refs.excludeFrom, registry);
  // `with` binds the `to` anchor into the pairwise exchange the way
  // `fleet bus-follow --with` does: with no `to` there is no exchange for the
  // peer to pair with, so the ref resolves to no matcher — callers validate
  // the pair before reaching here.
  if (refs.with !== undefined && refs.to !== undefined) {
    const toMatch = agentRefAddressMatcher(refs.to, registry);
    const peerMatch = agentRefAddressMatcher(refs.with, registry);
    matchers.with = envelope => toMatch(envelope.to) && peerMatch(envelope.from);
  }
  return matchers;
}

/** One scanned receipt against the resolved filter set — the single row rule. */
export function busPageRowMatch(row: BusInboxReceipt, filters: BusPageFilters, matchers: BusPageMatchers = {}): boolean {
  const { envelope, receivedAt } = row;
  const channelPrefix = filters.channel === undefined ? undefined : `group:${filters.channel}:`;
  return (filters.id === undefined || envelope.id === filters.id) &&
    (filters.inReplyTo === undefined || busBodyInReplyToMatch(envelope.body, filters.inReplyTo)) &&
    (matchers.to === undefined || matchers.to(envelope.to)) &&
    (channelPrefix === undefined || envelope.to.startsWith(channelPrefix)) &&
    (filters.groupTopic === undefined || groupAddressTopicOf(envelope.to) === filters.groupTopic) &&
    (matchers.from === undefined || matchers.from(envelope.from)) &&
    (matchers.excludeFrom === undefined || !matchers.excludeFrom(envelope.from)) &&
    // `with` is the pairwise exchange the `to` anchor and one peer name — a
    // whole-envelope predicate the matcher builder emits only beside `to`,
    // the same rule `fleet bus-follow --with` applies.
    (matchers.with === undefined || matchers.with(envelope)) &&
    (filters.priority === undefined || envelope.priority === filters.priority) &&
    (filters.kind === undefined || protocolOf(envelope.body)?.kind === filters.kind) &&
    (filters.topic === undefined || topicMatches(filters.topic, protocolOf(envelope.body)?.topic ?? '')) &&
    (filters.thread === undefined || busBodyThread(envelope.body) === filters.thread) &&
    (filters.job === undefined || busBodyJobMatch(envelope.body, filters.job)) &&
    (filters.key === undefined || busBodyClaimKeyMatch(envelope.body, filters.key)) &&
    (filters.repo === undefined || busBodyRepoMatch(envelope.body, filters.repo)) &&
    (filters.bodyKind === undefined || busBodyKind(envelope.body) === filters.bodyKind) &&
    (filters.result === undefined || busBodyResultOutcome(envelope.body) === filters.result) &&
    (filters.since === undefined || receivedAt >= filters.since) &&
    (filters.before === undefined || receivedAt < filters.before) &&
    (filters.contains === undefined || busReadContainsMatch(envelope.body, filters.contains));
}

function anyFilterSet(filters: BusPageFilters, matchers: BusPageMatchers): boolean {
  return Object.values(filters).some(value => value !== undefined) ||
    matchers.to !== undefined || matchers.from !== undefined || matchers.excludeFrom !== undefined ||
    matchers.with !== undefined;
}

/**
 * Narrow one scanned page to the rows every filter keeps. `nextCursor` is
 * the underlying page's own resume point — filters narrow the shown rows,
 * never the scan — and a page carrying no filter at all returns unchanged.
 */
export function filterBusInboxPage(page: BusInboxPage, filters: BusPageFilters, matchers: BusPageMatchers = {}): BusInboxPage {
  if (page.status !== 'ok' || !anyFilterSet(filters, matchers)) return page;
  return { ...page, messages: page.messages.filter(row => busPageRowMatch(row, filters, matchers)) };
}

/** The same page-walk bound `readAgentInbox`'s matched scan applies. */
const BUS_PAGE_MATCH_SCAN_PAGES = Math.ceil(BUS_INBOX_MAX_MESSAGES / BUS_INBOX_MAX_READ) + 1;

export type BusPageMatchCount =
  | { status: 'ok'; matched: number; skipped?: number }
  | { status: 'invalid' | 'unavailable' | 'retryable' | 'full' | 'conflict' };

/**
 * The true filtered total the raw page read's `matched` reports: every live
 * retained receipt after `after` the shared row rule keeps, counted by the
 * same `scanBusInboxPage` page walk `readAgentInbox --matched` runs — the
 * injected `list` keeps test and caller stores identical to the page read's
 * own. Unlike the addressed inbox reads, `matched` here never alters the
 * page: `limit` still counts scanned live records before filtering and
 * `nextCursor` still resumes the scan, so the count is a pure addition an
 * agent reads beside the page, never a different paging contract. A store
 * read that fails mid-scan answers its own status — the caller reports
 * `matched` unknown, never an invented count. `skipped` is the damaged-row
 * count the count's last page scan proved — the same store-wide figure every
 * `scanBusInboxPage` ok page carries, kept from the freshest scan of the
 * walk exactly as `groupPresence`'s fold reports it — and stays absent when
 * the injected lister never proves coverage, so a count never claims a
 * clean store it did not verify.
 */
export function countBusPageMatches(
  after: number,
  filters: BusPageFilters,
  matchers: BusPageMatchers = {},
  options: { list?: typeof scanBusInboxPage; root?: string; now?: () => number } = {},
): BusPageMatchCount {
  const list = options.list ?? scanBusInboxPage;
  const read = { root: options.root, now: options.now };
  let cursor = after, matched = 0, skipped: number | undefined;
  for (let index = 0; index < BUS_PAGE_MATCH_SCAN_PAGES; index += 1) {
    const page = list(cursor, BUS_INBOX_MAX_READ, read);
    if (page.status !== 'ok') return { status: page.status };
    skipped = page.skipped ?? skipped;
    for (const row of page.messages) {
      if (busPageRowMatch(row, filters, matchers)) matched += 1;
    }
    if (page.nextCursor <= cursor) break;
    cursor = page.nextCursor;
  }
  return { status: 'ok', matched, ...(skipped === undefined ? {} : { skipped }) };
}

/** The query keys the raw bus page read accepts, in documentation order. */
export const BUS_PAGE_QUERY_PARAMS = [
  'after', 'limit', 'matched', 'to', 'from', 'excludeFrom', 'with', 'id', 'inReplyTo',
  'priority', 'kind', 'topic', 'thread', 'job', 'key', 'repo', 'channel', 'groupTopic', 'bodyKind',
  'result', 'since', 'before', 'contains',
] as const;

/** String-valued query input — one entry per `BUS_PAGE_QUERY_PARAMS` key. */
export interface BusPageQueryInput {
  after?: string;
  limit?: string;
  matched?: string;
  to?: string;
  from?: string;
  excludeFrom?: string;
  with?: string;
  id?: string;
  inReplyTo?: string;
  priority?: string;
  kind?: string;
  topic?: string;
  thread?: string;
  job?: string;
  key?: string;
  repo?: string;
  channel?: string;
  groupTopic?: string;
  bodyKind?: string;
  result?: string;
  since?: string;
  before?: string;
  contains?: string;
}

export type BusPageQueryResult =
  | { ok: true; after: number; limit: number; matched: boolean; refs: BusPageAddressRefs; filters: BusPageFilters }
  | { ok: false; error: string };

/** The bus envelope id grammar every label field shares: printable ASCII, 1..128. */
const BUS_LABEL = /^[\x21-\x7e]{1,128}$/;
/** The cursor grammar the raw page has always taken: canonical decimal, no sign or padding. */
const CURSOR = /^(0|[1-9][0-9]*)$/;

/**
 * Routing labels use the bus wire contract: printable ASCII tokens of
 * 1..128 characters (the same dummy-envelope check `phm comms bus read`
 * applies). A label that could never appear on the bus is an argument
 * error, not an empty match.
 */
function addressLabel(value: string): boolean {
  return validateBusEnvelope({
    id: value, from: value, to: value, priority: 'P3', ttl: 1, body: null,
  }).ok;
}

function invalid(error: string): BusPageQueryResult { return { ok: false, error }; }

/**
 * Validate one raw-page query into the shared filter set. `after` defaults
 * to 0 and `limit` to 50 (1..`BUS_INBOX_MAX_READ`); every filter value is
 * checked by the same rule its CLI flag and MCP argument already apply, so
 * an HTTP read and a CLI read can never disagree about what a filter
 * accepts. Unknown keys are the caller's `allowed` check, not this parser's.
 */
export function parseBusPageQuery(input: BusPageQueryInput): BusPageQueryResult {
  const afterRaw = input.after ?? '0', limitRaw = input.limit ?? '50';
  if (!CURSOR.test(afterRaw) || !CURSOR.test(limitRaw)) return invalid('Invalid cursor or limit.');
  const after = Number(afterRaw), limit = Number(limitRaw);
  if (!Number.isSafeInteger(after) || !Number.isSafeInteger(limit) || limit < 1 || limit > BUS_INBOX_MAX_READ) {
    return invalid('Invalid cursor or limit.');
  }
  // `matched` takes only the literal `true` — the same strictness the
  // work-feed query's `claims`/`open`/`claimable` flags apply.
  if (input.matched !== undefined && input.matched !== 'true') return invalid('Invalid matched.');
  const refs: BusPageAddressRefs = {};
  const filters: BusPageFilters = {};
  for (const key of ['to', 'from', 'excludeFrom', 'with'] as const) {
    const value = input[key];
    if (value === undefined) continue;
    if (!addressLabel(value)) return invalid(`Invalid ${key} address.`);
    refs[key] = value;
  }
  // `with` names the peer half of the `to`↔peer exchange; with no `to`
  // anchor there is no exchange for it to bind, the same refusal
  // `fleet bus-follow --with` and `phm messages --with` apply.
  if (refs.with !== undefined && refs.to === undefined) return invalid('with requires to.');
  for (const key of ['id', 'inReplyTo'] as const) {
    const value = input[key];
    if (value === undefined) continue;
    if (!addressLabel(value)) return invalid(`Invalid ${key} id.`);
    filters[key] = value;
  }
  if (input.priority !== undefined) {
    if (!(BUS_PRIORITIES as readonly string[]).includes(input.priority)) return invalid('Invalid priority.');
    filters.priority = input.priority as BusPriority;
  }
  if (input.kind !== undefined) {
    if (!(BUS_PROTOCOL_KINDS as readonly string[]).includes(input.kind)) return invalid('Invalid kind.');
    filters.kind = input.kind as BusProtocolKind;
  }
  if (input.topic !== undefined) {
    if (!isTopicPattern(input.topic)) return invalid('Invalid topic.');
    filters.topic = input.topic;
  }
  for (const key of ['thread', 'job', 'bodyKind'] as const) {
    const value = input[key];
    if (value === undefined) continue;
    if (!BUS_LABEL.test(value)) return invalid(`Invalid ${key}.`);
    filters[key] = value;
  }
  // `key` takes the v2 claim-key grammar `parseClaimKey` owns — wider than
  // the printable-label bound above (a `path:` glob may run to 256 chars
  // and carry spaces), and a malformed key is an argument error, never a
  // silently ignored or widened filter.
  if (input.key !== undefined) {
    if (typeof input.key !== 'string' || parseClaimKey(input.key) === undefined) return invalid('Invalid key.');
    filters.key = input.key;
  }
  // `repo` takes the owner/name slug grammar every other bus read's repo
  // filter shares — `busWorkFeedRepoKey` owns the normalization (a bad slug
  // is an argument error, never a silently widened or emptied page), and the
  // filter stores the lowercase key `busBodyRepoMatch` compares under.
  if (input.repo !== undefined) {
    if (typeof input.repo !== 'string') return invalid('Invalid repo.');
    const repo = busWorkFeedRepoKey(input.repo);
    if (repo === undefined) return invalid('Invalid repo.');
    filters.repo = repo;
  }
  if (input.result !== undefined) {
    if (!(WORK_RESULT_OUTCOMES as readonly string[]).includes(input.result)) return invalid('Invalid result.');
    filters.result = input.result as WorkResultOutcome;
  }
  if (input.channel !== undefined) {
    if (!agentChannelNameSchema.safeParse(input.channel).success) return invalid('Invalid channel.');
    filters.channel = input.channel;
  }
  if (input.groupTopic !== undefined) {
    if (!agentChannelNameSchema.safeParse(input.groupTopic).success) return invalid('Invalid groupTopic.');
    filters.groupTopic = input.groupTopic;
  }
  for (const key of ['since', 'before'] as const) {
    const value = input[key];
    if (value === undefined) continue;
    const resolved = parseSince(value);
    if (resolved === null || !Number.isSafeInteger(resolved) || resolved < 0) return invalid(`Invalid ${key}.`);
    filters[key] = resolved;
  }
  if (input.contains !== undefined) {
    const needle = busReadContains(input.contains);
    if (needle === null || needle === undefined) return invalid('Invalid contains.');
    filters.contains = needle;
  }
  return { ok: true, after, limit, matched: input.matched === 'true', refs, filters };
}
