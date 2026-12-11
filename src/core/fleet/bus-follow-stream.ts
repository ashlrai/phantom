/** Bounded resumable local observation only. Bodies are untrusted data, never dispatched. */
import { performance } from 'node:perf_hooks';
import { isAbsolute } from 'node:path';
import { BUS_INBOX_MAX_READ, scanBusInboxPage, type BusInboxPage } from './bus-inbox.js';
import { groupAddressTopicOf } from './bus-group.js';
import { BUS_PRIORITIES, BUS_PROTOCOL_KINDS, isTopicPattern, protocolOf, topicMatches,
  type BusEnvelope, type BusPriority, type BusProtocolKind } from './bus-envelope.js';
import { agentChannelNameSchema, agentPendingAddressMatcher, agentRefAddressMatcher, readAgentRegistry } from '../agents/bus-identity.js';
import { busBodyInReplyToMatch, busBodyJobMatch, busReadContains, busReadContainsMatch } from '../agents/bus-unified.js';
import { busBodyClaimKeyMatch, busBodyKind, busBodyRepoMatch, busBodyResultOutcome, busBodyThread, parseClaimKey,
  WORK_RESULT_OUTCOMES, type WorkResultOutcome } from '../agents/bus-v2-schema.js';
import { busWorkFeedRepoKey } from '../agents/bus-work-feed-read.js';

export const BUS_FOLLOW_MAX_DURATION_MS = 3_600_000;
export const BUS_FOLLOW_MIN_INTERVAL_MS = 100;
export const BUS_FOLLOW_MAX_INTERVAL_MS = 60_000;
export const BUS_FOLLOW_DEFAULT_INTERVAL_MS = 250;

/** Printable ASCII routing labels, same constraint as the wire token fields. */
const label = (value: unknown): value is string =>
  typeof value === 'string' && /^[\x21-\x7e]{1,128}(?![\s\S])/.test(value);

export interface BusFollowRequest {
  /** Nonnegative safe cursor to resume after; 0 follows from the first retained row. */
  after: number;
  /** Bounded lifetime is mandatory: 1..3600000 milliseconds. */
  durationMs: number;
  /** Optional routing-label filter, resolved once at stream start through the
   * agent identity registry: every label of one registered identity — handle,
   * `agent:` address, stable id or alias — plus the `group:<channel>:<topic>`
   * addresses of channels the identity belongs to, minus the identity's own
   * channel posts. This is the shared "addressed to this agent" rule `bus
   * next` claims by, `work mine` lists and the agent inbox shows, so the
   * stream sees the same pending set those reads report. A `--to` naming no
   * registered identity, membership in no channel, and an unreadable registry
   * keep exact-label matching, so unknown identity state never widens the
   * stream. While the registry stays unreadable that degraded match is all
   * the stream has, so a row only this matcher rejects may still be addressed
   * mail once the registry recovers: the checkpoint then holds behind the
   * first such row — later matches still emit and a resume replays the held
   * span at-least-once — instead of checkpointing past mail that might be
   * ours. Filtering is not authentication. */
  to?: string;
  /** Optional channel filter: keeps only envelopes addressed to
   * `group:<channel>:*` — the room's whole traffic under every topic, the
   * same raw `to`-prefix rule `phm messages --channel`, `agents bus wakes
   * --channel`, `channel read` and the work feed's `--channel` apply, so
   * one room's stream is a single flag instead
   * of one `--to group:<channel>:<topic>` per topic. The value is the strict
   * channel-name grammar; matching is a raw prefix on the routing label, so
   * it needs no registry and never widens on unknown state — the addressed
   * `agents bus inbox --channel` resolves the same prefix only across
   * channels the agent belongs to. Checkpoints
   * still advance past filtered rows exactly like every other filter. */
  channel?: string;
  /** Optional job filter: the same `busBodyJobMatch` citation rule
   * `agents bus inbox --job` applies — a `work.post`/`work.status`/
   * `work.result`/`wake` body declaring the `jobId`, a `worker-handoff`
   * assigning that fleet job id through `taskId`, or a `note`/`context`
   * body carrying the `job:<id>` thread label. Every other body kind cites
   * no job and never matches; a job citation never depends on the registry,
   * so checkpoints still advance past these filtered rows and a job-scoped
   * stream resumes on the same cursor. */
  job?: string;
  /** Optional claim-key filter: only envelopes whose body declares a claim
   * key overlapping this validated v2 claim key emit — the same
   * `busBodyClaimKeyMatch`/`claimKeysOverlap` verdict `comms bus
   * read|watch --key`, `fleet job --bus --key`, `fleet_bus_inbox`'s `key`,
   * `agents bus inbox --key`, `work statuses --key` and the work feed's
   * `--key` apply: a `work.post` body's `claimKeys` entry or a
   * `work.claim`/`work.release`/`work.result` body's own `claimKey`, a
   * `repo:` query also matching declared `path:` keys in that repo,
   * every other body kind and a body declaring no key never matching.
   * The value takes the v2 claim-key grammar `parseClaimKey` owns —
   * deliberately wider than the printable `label` bound, since a `path:`
   * glob may run to 256 chars and carry spaces — so a malformed key is
   * an invalid request, never a silently widened match; checkpoints still
   * advance past filtered rows exactly like every other filter. */
  key?: string;
  /** Optional repo filter: only envelopes whose body provably scopes to
   * this one `owner/name` repo emit — the same `busBodyRepoMatch` verdict
   * and `busWorkFeedRepoKey` normalization `agents bus inbox --repo`,
   * `agents bus follow --repo`, `comms bus read|watch --repo`,
   * `fleet_bus_inbox`'s `repo`, `work feed --repo`, `work statuses
   * --repo`, `claim list --repo`, `claim-next --repo`, `work mine
   * --repo`, `dead-letters --repo`, `channel read --repo` and the work
   * feed's `--repo` apply: a `work.post` body's own `repo` slug equal
   * case-insensitively, or any claim key the body declares repo-scoped
   * to it (a `repo:`/`path:`/`pr:` key; a `queue:` key names no repo and
   * never matches). Bodies naming no repo — notes, contexts, statuses,
   * wakes, handoffs, claimable work — never match, so "stream only this
   * repo's traffic" is one filtered follow; the value takes the
   * owner/name slug grammar `busWorkFeedRepoKey` owns, so a value
   * outside it is an invalid request, never a silently widened match;
   * checkpoints still advance past filtered rows exactly like every
   * other filter. */
  repo?: string;
  /** Optional sender filter: the same `agentRefAddressMatcher` rule
   * `agents bus inbox --from` and `comms bus read --from` apply — a handle,
   * `agent:` address, stable id or alias resolves through the registry to
   * every label of that identity; a sender resolving to no identity and an
   * unreadable registry keep exact-label matching, so unknown identity state
   * never widens the stream, and the unreadable-registry checkpoint hold
   * `to` describes applies: a row only this matcher rejects is never
   * checkpointed past while the registry is down. Filtering is not
   * authentication. */
  from?: string;
  /** Optional sender-exclusion filter: the same `agentRefAddressMatcher` rule
   * `comms bus read|watch --exclude-from` and `fleet_bus_inbox`'s `excludeFrom`
   * apply — a handle, `agent:` address, stable id or alias resolves through
   * the registry to every label of that identity; a sender resolving to no
   * identity and an unreadable registry keep exact-label matching, so unknown
   * identity state never widens the stream. Every envelope whose `from` label
   * matches is skipped while checkpoints still advance past it exactly like
   * every other filter. Filtering is not authentication. */
  excludeFrom?: string;
  /** Optional peer filter: keeps only the two-way exchange the `--to` agent
   * and one peer name — the same pairwise rule `agents bus inbox --with`,
   * `agents bus follow --with`, `phm messages --with` and `agents
   * conversations --with` apply. An envelope emits only when its `to` label
   * is addressed to the `--to` ref's identity — the strict identity-label
   * match that excludes the member-channel posts `--to` alone streams — and
   * its `from` label matches every registered spelling of the `--with` peer,
   * so "stream only our private pending thread with the reviewer" is one
   * filtered follow instead of the room traffic `--to` also carries.
   * `--with` requires `--to`: without an addressed agent there is no
   * exchange for the pairwise rule to bind, so the combination is an invalid
   * request, never a widened stream. An unresolvable ref on either side and
   * an unreadable registry keep exact-label matching, so unknown identity
   * state never widens the stream; filtering is not authentication.
   * Checkpoints still advance past filtered rows exactly like every other
   * filter, except the unreadable-registry hold `to` describes. */
  with?: string;
  /** Optional priority filter: exact `BUS_PRIORITIES` match on
   * `envelope.priority`, the same field `agents bus inbox --priority` and
   * `channel read --priority` narrow on. */
  priority?: BusPriority;
  /** Optional thread filter: `busBodyThread` on `note`/`context` bodies —
   * the same field `agents bus inbox --thread` and `channel read --thread`
   * match; bodies carrying no thread never match. */
  thread?: string;
  /** Optional received-at floor in epoch ms: rows received before the cutoff
   * never emit, the same inclusive `receivedAt >= since` match
   * `agents bus inbox --since` resolves its grammar to once per read. */
  since?: number;
  /** Optional received-at ceiling in epoch ms: rows received at or after the
   * cutoff never emit — the exclusive `receivedAt < before` match
   * `comms bus read|watch --before` and `fleet_bus_inbox`'s `before` apply,
   * composing with `since` into one `[since, before)` window where a row
   * stamped exactly at either bound never matches. */
  before?: number;
  /** Optional text filter: the same `busReadContainsMatch` rule
   * `agents bus inbox --contains`, `channel read --contains`,
   * `comms bus read|watch --contains` and `phm messages --contains`
   * apply — a case-insensitive substring over the envelope's scrubbed
   * one-line summary, never the raw body, so a secret-shaped value stays
   * unfindable and protocol-v1 payloads stay opaque to it. Bounded free
   * text, validated by `busReadContains`; checkpoints still advance past
   * filtered rows exactly like every other filter. */
  contains?: string;
  /** Optional exact envelope-id filter: only the receipt carrying this id
   * emits — the same exact, case-sensitive match `comms bus
   * read|watch --id` and `fleet_bus_inbox`'s `id` apply. Ids are transport
   * data, never authenticated identity; checkpoints still advance past
   * filtered rows exactly like every other filter. */
  id?: string;
  /** Optional reply-correlation filter: only envelopes whose object body
   * carries `inReplyTo` equal to this id emit — the shared
   * `busBodyInReplyToMatch` own-property, case-sensitive match `comms bus
   * read|watch --in-reply-to`, `fleet_bus_inbox`'s `inReplyTo`, `phm
   * messages --in-reply-to`, `agents bus inbox --in-reply-to` and
   * `channel read --in-reply-to` apply. An application convention, not
   * an envelope field or authenticated identity; checkpoints still advance
   * past filtered rows exactly like every other filter. */
  inReplyTo?: string;
  /** Optional protocol-v1 body-kind filter: only envelopes whose body
   * carries `protocol.kind` equal to this kind emit — the same
   * `protocolOf(body)?.kind` match `comms bus read|watch --kind` and
   * `fleet_bus_inbox`'s `kind` apply. Bodies without a `protocol` object
   * never match; checkpoints still advance past filtered rows exactly like
   * every other filter. */
  kind?: BusProtocolKind;
  /** Optional protocol-v1 topic filter: only envelopes whose body carries
   * `protocol.topic` matching this name or namespace prefix emit — the same
   * `topicMatches` rule `comms bus read|watch --topic` and `fleet_bus_inbox`'s
   * `topic` apply, so `fleet.*` matches `fleet.deploy` but never a
   * malformed topic. Bodies without a protocol topic never match;
   * checkpoints still advance past filtered rows exactly like every other
   * filter. */
  topic?: string;
  /** Exact topic component of a well-formed group address. */
  groupTopic?: string;
  /** Optional body-kind filter: only envelopes whose body carries that exact
   * kind discriminator emit — the same `busBodyKind` own-field exact match
   * `agents bus inbox --body-kind`, `agents bus channel read --body-kind`,
   * `agents bus wakes --body-kind`, `agents conversations --body-kind` and
   * `phm messages --body-kind` apply: the v2 `kind` field, else a
   * bus-transport v1 `protocol.kind`, else the `type`/`schema` a kindless
   * notice keys on, matched exactly and case-sensitively. A body carrying
   * no discriminator never matches and an unrecognized but printable value
   * is an honest empty stream, never an error and never a widened one;
   * checkpoints still advance past filtered rows exactly like every other
   * filter. */
  bodyKind?: string;
  /** Optional work-result outcome filter: only `work.result` bodies whose
   * own `outcome` strictly equals this code emit — the same
   * `busBodyResultOutcome` own-field match and `WORK_RESULT_OUTCOMES`
   * vocabulary `phm messages --result`, `agents messages --result`,
   * `fleet messages`, `bus recent`, `fleet_agent_messages`'s `result` and
   * the work feed's `--result` share. Every other body kind — including a
   * `work.release` body's own `released`/`completed` outcome, a different
   * vocabulary — and a `work.result` carrying no outcome never match, so
   * "stream only the failed result receipts" is one filtered follow;
   * checkpoints still advance past filtered rows exactly like every other
   * filter. */
  result?: WorkResultOutcome;
  /** Bounded wait-for-reply: requires `inReplyTo` — the same rule
   * `comms bus watch --until-reply` applies to its `--in-reply-to`. The
   * stream ends `replied` on the first page that emits a match: under the
   * `inReplyTo` filter every emitted row already cites the awaited id, so a
   * non-empty emitted page is the answer arriving. The `durationMs`
   * deadline still bounds a reply that never comes — the stream then ends
   * `expired` exactly like an unflagged follow — and both terminal states
   * emit the final resume checkpoint. Without `inReplyTo` the flag is an
   * invalid request, never a widened stream. */
  untilReply?: boolean;
  intervalMs?: number;
  /** Selects an existing local store; never creates or mutates inbox files. */
  root?: string;
}

export function validBusFollowRequest(request: BusFollowRequest): boolean {
  return Number.isSafeInteger(request.after) && request.after >= 0 &&
    Number.isSafeInteger(request.durationMs) && request.durationMs >= 1 && request.durationMs <= BUS_FOLLOW_MAX_DURATION_MS &&
    (request.to === undefined || label(request.to)) &&
    (request.channel === undefined || agentChannelNameSchema.safeParse(request.channel).success) &&
    (request.job === undefined || label(request.job)) &&
    // `key` takes the v2 claim-key grammar `parseClaimKey` owns — wider
    // than `label` (a path: glob may run to 256 chars and carry spaces) —
    // and a malformed key is an invalid request, never a widened match.
    (request.key === undefined ||
      (typeof request.key === 'string' && parseClaimKey(request.key) !== undefined)) &&
    // `repo` takes the same owner/name slug grammar every bus read's
    // `--repo` validates — `busWorkFeedRepoKey` normalizes the lowercase
    // key `busBodyRepoMatch` compares — and a value outside it is an
    // invalid request, never a widened match.
    (request.repo === undefined ||
      (typeof request.repo === 'string' && busWorkFeedRepoKey(request.repo) !== undefined)) &&
    (request.from === undefined || label(request.from)) &&
    (request.excludeFrom === undefined || label(request.excludeFrom)) &&
    (request.with === undefined || label(request.with)) &&
    // --with binds the --to agent's stream to one peer's exchange; with no
    // --to there is no addressed agent for the pairwise rule to name.
    (request.with === undefined || request.to !== undefined) &&
    (request.priority === undefined || BUS_PRIORITIES.includes(request.priority)) &&
    (request.thread === undefined || label(request.thread)) &&
    (request.since === undefined || (Number.isSafeInteger(request.since) && request.since >= 0)) &&
    (request.before === undefined || (Number.isSafeInteger(request.before) && request.before >= 0)) &&
    busReadContains(request.contains) !== null &&
    (request.id === undefined || label(request.id)) &&
    (request.inReplyTo === undefined || label(request.inReplyTo)) &&
    (request.kind === undefined || (BUS_PROTOCOL_KINDS as readonly string[]).includes(request.kind)) &&
    (request.topic === undefined || isTopicPattern(request.topic)) &&
    (request.groupTopic === undefined || agentChannelNameSchema.safeParse(request.groupTopic).success) &&
    (request.bodyKind === undefined || label(request.bodyKind)) &&
    (request.result === undefined ||
      (WORK_RESULT_OUTCOMES as readonly string[]).includes(request.result)) &&
    // --until-reply is the bounded wait-for-reply: it only means something
    // scoped to the awaited reply's citation, so it requires --in-reply-to
    // the same way comms bus watch --until-reply requires its own.
    (request.untilReply === undefined || request.untilReply === true) &&
    (request.untilReply !== true || request.inReplyTo !== undefined) &&
    (request.intervalMs === undefined || (Number.isSafeInteger(request.intervalMs) &&
      request.intervalMs >= BUS_FOLLOW_MIN_INTERVAL_MS && request.intervalMs <= BUS_FOLLOW_MAX_INTERVAL_MS)) &&
    (request.root === undefined || (isAbsolute(request.root) && !request.root.includes('\0')));
}

export type BusFollowRecord =
  | { type: 'message'; cursor: number; receivedAt: number; envelope: BusEnvelope }
  | { type: 'checkpoint'; cursor: number;
      /** Damaged retained rows the page scan behind this checkpoint skipped —
       * the same verified count `scanBusInboxPage` reports as `skipped`,
       * carried from the most recent successful page read (0 on a clean or
       * verified-absent store). Absent only when no ok page ever ran, so a
       * stream that never verified coverage never claims the clean 0. */
      skipped?: number };

export type BusFollowStatus = 'expired' | 'replied' | 'cancelled' | 'source-unavailable' | 'output-unavailable' | 'invalid';

export interface BusFollowResult {
  status: BusFollowStatus;
  /** Greatest checkpoint the output stream accepted: the safe at-least-once resume cursor. */
  cursor: number;
  /** Message records accepted by the output stream. */
  delivered: number;
  elapsedMs: number;
  /** Damaged retained rows the most recent successful page scan skipped —
   * the same verified count every tolerant bus read reports as `skipped`;
   * absent when no ok page ever ran. */
  skipped?: number;
}

export interface BusFollowDependencies {
  /** Resolves when the record is accepted by the output stream; throws or rejects on failure. */
  emit: (record: BusFollowRecord) => void | Promise<void>;
  list?: typeof scanBusInboxPage;
  signal?: AbortSignal;
  /** Wall clock forwarded to the reader for TTL evaluation (defaults to Date.now). */
  now?: () => number;
  /** Monotonic millisecond clock for the deadline (defaults to performance.now). */
  clock?: () => number;
}

type OkPage = Extract<BusInboxPage, { status: 'ok' }>;

function wait(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    if (signal?.aborted || ms <= 0) { resolve(); return; }
    const done = (): void => { clearTimeout(timer); signal?.removeEventListener('abort', done); resolve(); };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
  });
}

/** A page must report a non-regressing scan position over strictly ordered rows. */
function sanePage(page: OkPage, cursor: number): boolean {
  return Number.isSafeInteger(page.nextCursor) && page.nextCursor >= cursor &&
    page.messages.length <= BUS_INBOX_MAX_READ &&
    page.messages.every((row, index) => !!row &&
      Number.isSafeInteger(row.cursor) && row.cursor <= page.nextCursor &&
      row.cursor > (index === 0 ? cursor : page.messages[index - 1]!.cursor) &&
      Number.isSafeInteger(row.receivedAt) && row.receivedAt >= 0);
}

/** Polls the retained local inbox until the duration expires, emitting each live
 * matching receipt once and a checkpoint whenever the safe resume position
 * advances. A checkpoint is offered only after every preceding message record
 * was accepted, so the returned cursor is always a safe at-least-once resume
 * point. The page read is the tolerant `scanBusInboxPage` walk every raw
 * page read shares: a damaged retained row is skipped and counted in the
 * page's `skipped` instead of failing the stream, and every checkpoint —
 * including the final one an expired stream emits — and the result carry
 * that verified count, 0 on a clean or verified-absent store and absent
 * only until an ok page first verifies the store, so a stream parked on a
 * partially damaged store never passes as complete coverage. While the
 * identity registry is unreadable the include matchers
 * (`--to`, `--from`, `--with`) degrade to exact labels, so a row only they
 * reject may match after recovery: the checkpoint then holds behind the first
 * such row — the scan still moves forward and later matches still emit —
 * instead of advancing past mail a resume would never replay. Retryable
 * contention is retried within the deadline; unavailable, invalid or
 * malformed pages fail closed without emitting a falsely advanced checkpoint. */
export async function followBusStream(request: BusFollowRequest, deps: BusFollowDependencies): Promise<BusFollowResult> {
  const clock = deps.clock ?? (() => performance.now());
  const started = clock();
  if (!validBusFollowRequest(request) || typeof deps.emit !== 'function') {
    return { status: 'invalid', cursor: 0, delivered: 0, elapsedMs: Math.max(0, Math.floor(clock() - started)) };
  }
  const deadline = started + request.durationMs;
  const interval = request.intervalMs ?? BUS_FOLLOW_DEFAULT_INTERVAL_MS;
  const list = deps.list ?? scanBusInboxPage;
  const options = { root: request.root, now: deps.now };
  const registryRead = readAgentRegistry({ root: request.root });
  const registry = registryRead.status === 'ok' ? registryRead.registry : undefined;
  const addressedTo = request.to === undefined ? () => true : agentPendingAddressMatcher(request.to, registry);
  const channelPrefix = request.channel === undefined ? undefined : `group:${request.channel}:`;
  const fromMatch = request.from === undefined ? undefined : agentRefAddressMatcher(request.from, registry);
  const excludeFromMatch = request.excludeFrom === undefined ? undefined : agentRefAddressMatcher(request.excludeFrom, registry);
  // validBusFollowRequest refuses --with without --to, so request.to is set
  // whenever exchangeMatch is built. The pairwise rule binds both ends
  // through the same agentRefAddressMatcher identity-label matching --from
  // and --exclude-from use: `to` must be a label of the --to agent's identity
  // — never a member-channel post --to alone streams — and `from` must match
  // the --with peer's registered labels.
  const exchangeMatch = request.with === undefined ? undefined
    : { to: agentRefAddressMatcher(request.to!, registry), from: agentRefAddressMatcher(request.with, registry) };
  // The request passed validBusFollowRequest, so the needle is normalized text or absent.
  const containsNeedle = busReadContains(request.contains) ?? undefined;
  // Same for the repo slug: validation already proved it parses, so the
  // normalized lowercase key `busBodyRepoMatch` compares is defined here.
  const repoKey = request.repo === undefined ? undefined : busWorkFeedRepoKey(request.repo);
  const emit = async (record: BusFollowRecord): Promise<boolean> => {
    try { await deps.emit(record); return true; } catch { return false; }
  };
  const aborted = (): boolean => deps.signal?.aborted === true;
  const pause = (): Promise<void> => wait(Math.max(0, Math.min(interval, deadline - clock())), deps.signal);
  let cursor = request.after, delivered = 0, status: BusFollowStatus = 'expired';
  // The scan position and the resume checkpoint decouple while the registry
  // is unreadable: holdCursor is the first row the degraded exact-label
  // include matchers rejected, and every checkpoint stays behind it so a
  // resume after recovery replays that span instead of skipping it.
  let checkpointCursor = request.after, holdCursor: number | undefined;
  // The damaged-row count the latest ok page verified; absent until one runs
  // so an unverified stream never reports the clean 0 a verified scan does.
  let skipped: number | undefined;
  try {
    poll: for (;;) {
      if (aborted()) { status = 'cancelled'; break; }
      if (clock() >= deadline) break;
      const page = list(cursor, BUS_INBOX_MAX_READ, options);
      if (aborted()) { status = 'cancelled'; break; }
      if (page.status === 'retryable') { await pause(); continue; }
      if (page.status !== 'ok' || !sanePage(page, cursor)) { status = 'source-unavailable'; break; }
      skipped = page.skipped;
      let accepted = true;
      const deliveredBefore = delivered;
      for (const row of page.messages) {
        // Registry-free filters first: a row failing one can never match,
        // whether or not the identity registry is readable.
        if (channelPrefix !== undefined && !row.envelope.to.startsWith(channelPrefix)) continue;
        if (request.groupTopic !== undefined && groupAddressTopicOf(row.envelope.to) !== request.groupTopic) continue;
        if (request.id !== undefined && row.envelope.id !== request.id) continue;
        if (request.inReplyTo !== undefined && !busBodyInReplyToMatch(row.envelope.body, request.inReplyTo)) continue;
        if (request.job !== undefined && !busBodyJobMatch(row.envelope.body, request.job)) continue;
        if (request.key !== undefined && !busBodyClaimKeyMatch(row.envelope.body, request.key)) continue;
        if (repoKey !== undefined && !busBodyRepoMatch(row.envelope.body, repoKey)) continue;
        if (request.priority !== undefined && row.envelope.priority !== request.priority) continue;
        if (request.kind !== undefined && protocolOf(row.envelope.body)?.kind !== request.kind) continue;
        if (request.topic !== undefined && !topicMatches(request.topic, protocolOf(row.envelope.body)?.topic ?? '')) continue;
        if (request.bodyKind !== undefined && busBodyKind(row.envelope.body) !== request.bodyKind) continue;
        if (request.result !== undefined && busBodyResultOutcome(row.envelope.body) !== request.result) continue;
        if (request.thread !== undefined && busBodyThread(row.envelope.body) !== request.thread) continue;
        if (request.since !== undefined && row.receivedAt < request.since) continue;
        if (request.before !== undefined && row.receivedAt >= request.before) continue;
        if (containsNeedle !== undefined && !busReadContainsMatch(row.envelope.body, containsNeedle)) continue;
        // An exact-label --exclude-from drop stays dropped once the registry
        // recovers, so it never holds the checkpoint.
        if (excludeFromMatch !== undefined && excludeFromMatch(row.envelope.from)) continue;
        // The include matchers widen once the registry reads again, so a row
        // only they reject is indeterminate while it is unreadable.
        if (!addressedTo(row.envelope.to, row.envelope.from) ||
            (fromMatch !== undefined && !fromMatch(row.envelope.from)) ||
            (exchangeMatch !== undefined &&
              !(exchangeMatch.to(row.envelope.to) && exchangeMatch.from(row.envelope.from)))) {
          if (registry === undefined && holdCursor === undefined) holdCursor = row.cursor;
          continue;
        }
        // A scan or filter can cross the deadline before the first match
        // is offered. Keep the previous resume cursor so that match can be
        // replayed. Once a reply page starts delivery, let the page settle.
        if (request.untilReply === true && delivered === deliveredBefore && clock() >= deadline) break poll;
        if (!(await emit({ type: 'message', cursor: row.cursor, receivedAt: row.receivedAt, envelope: row.envelope }))) {
          status = aborted() ? 'cancelled' : 'output-unavailable';
          accepted = false;
          break;
        }
        delivered += 1;
      }
      if (!accepted) break;
      cursor = page.nextCursor;
      const safeCursor = holdCursor === undefined ? page.nextCursor : holdCursor - 1;
      if (safeCursor > checkpointCursor) {
        if (!(await emit({ type: 'checkpoint', cursor: safeCursor,
            ...(skipped === undefined ? {} : { skipped }) }))) {
          status = aborted() ? 'cancelled' : 'output-unavailable';
          break;
        }
        checkpointCursor = safeCursor;
      }
      // The bounded wait-for-reply ends on the first page that emits a
      // match: under the required --in-reply-to filter every delivered row
      // already cites the awaited id, so one accepted message is the answer
      // arriving — the same "non-empty filtered page is the reply" rule
      // comms bus watch --until-reply applies.
      if (request.untilReply === true && delivered > deliveredBefore) {
        status = 'replied';
        break;
      }
      if (page.messages.length === BUS_INBOX_MAX_READ) continue;
      await pause();
    }
  } catch { status = 'source-unavailable'; }
  // 'expired' and 'replied' are the two clean terminal states: both end
  // with the final resume checkpoint so the consumer always leaves with a
  // safe at-least-once cursor.
  if ((status === 'expired' || status === 'replied') && !(await emit({ type: 'checkpoint', cursor: checkpointCursor,
      ...(skipped === undefined ? {} : { skipped }) }))) status = 'output-unavailable';
  return { status, cursor: checkpointCursor, delivered, elapsedMs: Math.max(0, Math.floor(clock() - started)),
    ...(skipped === undefined ? {} : { skipped }) };
}
