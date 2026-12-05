import { readOwnerChatReceipts, ownerChatRoot, verifiedOwnerChat, ownerChatReceiptState } from './chat-owner-receipts.js';
/** Read-only channel projection. Routing labels and human flags are not authority. */
import { createHash } from 'node:crypto';
import { scanBusInbox, type BusInboxOptions } from '../fleet/bus-inbox.js';
import { BUS_PRIORITIES, type BusPriority } from '../fleet/bus-envelope.js';
import { scrubSecrets } from '../util/scrub.js';
import { busBodySchema } from './bus-v2-schema.js';
import { readAgentRegistry, resolveAgent, agentChannelNameSchema, agentRefAddressMatcher } from './bus-identity.js';
import { busBodyInReplyTo, busBodyInReplyToMatch, busReadContains, busReadContainsMatch, labelIdentityOf } from './bus-unified.js';
import { groupAddress } from '../fleet/bus-group.js';

export const CHAT_SCHEMA = 'agent-chat.v1';
/** The `run:<id>`/`outcome:<id>` thread grammar `agents chat read` takes — exported so the MCP adapters validate the same rule the read applies. */
export const CHAT_THREAD_PATTERN = /^(outcome|run):[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/;
const THREAD = CHAT_THREAD_PATTERN;
/** The printable-label rule the shared bus reads apply to `--id` and `--in-reply-to`. */
const BUS_TOKEN = /^[\x21-\x7e]{1,128}$/;
const COLORS = ['#2563eb', '#7c3aed', '#059669', '#d97706', '#db2777', '#0891b2'];
export interface ChatMessage {
  id: string; cursor: number; receivedAt: number; thread: string; agentId: string;
  kind: 'message' | 'interjection'; text: string;
}
export interface ChatParticipant {
  agentId: string; handle: string; displayName: string; engine: string | null;
  avatarColor: string; state: 'unknown';
}
export interface ChatThread { id: string; messageCount: number; lastCursor: number }
export type ChatResult = {
  status: 'ok'; schema: typeof CHAT_SCHEMA; channel: string; asOf: number;
  participants: ChatParticipant[]; threads: ChatThread[]; messages: ChatMessage[];
  nextCursor: number; hasMore: boolean; retention: 'live-retained-only';
  /** Damaged retained rows the tolerant scan skipped while reading — the
   * verified count, 0 on a clean or verified-missing store, so a partial
   * transcript never passes as complete. */
  skipped: number;
  /** `read` pages only: `matched` is the filtered total of the thread's
   * retained messages after `after` before the `limit` slice, and `omitted`
   * the matched rows beyond the shown page — the same honest-truncation pair
   * every bounded bus read reports, so a cut page never passes a slice off
   * as the whole thread. `list` has no message page (its threads already
   * carry per-thread counts), so neither field appears there. */
  matched?: number; omitted?: number;
} | { status: 'invalid' | 'unavailable' | 'retryable' | 'unknown-channel' };
export interface ChatQuery {
  channel: string; thread?: string; after?: number; limit?: number;
  /** The shared bus read filters, applied to every admitted channel row before
   * the thread index and the message page are built: `from`/`excludeFrom` match
   * the envelope sender label through `agentRefAddressMatcher`, `contains` the
   * same scrubbed one-line summary every bus read's `--contains` matches (for
   * the note/context bodies chat admits, that summary is the projected text),
   * `since`/`before` the `[since, before)` window on `receivedAt`, `id` the
   * exact envelope id, `inReplyTo` the body's own reply citation and `priority`
   * keeps only envelopes stamped with that exact P0..P3 band — the same match
   * every other bus read's `--priority` applies, so urgent room traffic is one
   * filtered read. */
  from?: string; excludeFrom?: string; contains?: string;
  since?: number; before?: number; id?: string; inReplyTo?: string; priority?: BusPriority;
  /**
   * Exchange-peer filter: a handle, `agent:<handle>`, stable id or alias,
   * resolved through the same identity-label rule `from`/`excludeFrom`
   * apply — the room analog of every other bus read's `--with`, since a
   * chat transcript has no addressed agent for the pairwise `to`↔peer
   * rule to bind (every admitted row's `to` is a `group:<channel>:<topic>`
   * room address, never a peer). It keeps the rows that are the peer's
   * side of an exchange in the room: rows the peer authored under any of
   * its registered labels, plus rows whose body cites — through its own
   * `inReplyTo` field, the same own-property exact read
   * `busBodyInReplyToMatch` applies — any retained envelope the peer
   * authored, wherever that envelope was addressed. The peer's
   * authored-envelope ids are collected across the retained scan ahead of
   * each row, independent of the other filters, so a reply resolves its
   * citation even when the cited post sits outside the shown slice or
   * another topic; a real reply always cites an envelope that precedes it
   * in the retained order, while a citation to an expired or
   * never-retained envelope, a forward citation, a `replyTo` alias and a
   * substring never match, and an unresolvable ref keeps exact-label
   * matching so unknown identity state never widens. It composes with
   * every other filter.
   */
  with?: string;
  /**
   * Room-topic filter: keep only rows addressed to the one
   * `group:<channel>:<topic>` room — the same exact room-topic match
   * `agents bus channel read --topic` applies, so a channel running several
   * rooms reads one room's conversation instead of every topic's. The value
   * takes the shared room/topic grammar `groupAddress` enforces; an invalid
   * topic is an `invalid` read, never a widened one.
   */
  topic?: string;
}

/** Local owner read boundary only; never combines DMs, inboxes, or external transports.
 * Owner interjections require a matching accepted ingress receipt; a human flag
 * alone grants neither owner attribution nor permission to execute.
 */
export function readAgentChat(query: ChatQuery, options: BusInboxOptions = {}): ChatResult {
  const after = query.after ?? 0, limit = query.limit ?? 100;
  const containsNeedle = busReadContains(query.contains);
  if (!agentChannelNameSchema.safeParse(query.channel).success ||
      (query.thread !== undefined && !THREAD.test(query.thread)) ||
      !Number.isSafeInteger(after) || after < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100 ||
      (query.from !== undefined && (typeof query.from !== 'string' || query.from.length === 0 || query.from.length > 128)) ||
      (query.excludeFrom !== undefined &&
        (typeof query.excludeFrom !== 'string' || query.excludeFrom.length === 0 || query.excludeFrom.length > 128)) ||
      (query.with !== undefined &&
        (typeof query.with !== 'string' || query.with.length === 0 || query.with.length > 128)) ||
      (query.since !== undefined && (!Number.isSafeInteger(query.since) || query.since < 0)) ||
      (query.before !== undefined && (!Number.isSafeInteger(query.before) || query.before < 0)) ||
      (query.id !== undefined && (typeof query.id !== 'string' || !BUS_TOKEN.test(query.id))) ||
      (query.inReplyTo !== undefined && (typeof query.inReplyTo !== 'string' || !BUS_TOKEN.test(query.inReplyTo))) ||
      (query.priority !== undefined && !BUS_PRIORITIES.includes(query.priority)) ||
      containsNeedle === null) {
    return { status: 'invalid' };
  }
  // The room-topic filter resolves to the one exact `group:<channel>:<topic>`
  // address `channel read --topic` matches; an unparseable topic refuses the
  // read rather than widening it to every room.
  let exact: string | undefined;
  if (query.topic !== undefined) {
    try { exact = groupAddress(query.channel, query.topic); }
    catch { return { status: 'invalid' }; }
  }
  const asOf = (options.now ?? Date.now)();
  if (!Number.isSafeInteger(asOf) || asOf < 0) return { status: 'invalid' };
  const fixed = { ...options, now: () => asOf };
  const registry = readAgentRegistry(fixed);
  if (registry.status !== 'ok') return { status: 'unavailable' };
  const fromMatch = query.from === undefined ? undefined
    : agentRefAddressMatcher(query.from, registry.registry, labelIdentityOf(registry.registry));
  const excludeFromMatch = query.excludeFrom === undefined ? undefined
    : agentRefAddressMatcher(query.excludeFrom, registry.registry, labelIdentityOf(registry.registry));
  const withMatch = query.with === undefined ? undefined
    : agentRefAddressMatcher(query.with, registry.registry, labelIdentityOf(registry.registry));
  // The ids of every envelope the exchange peer authored across the retained
  // scan — collected ahead of each row so a reply's own `inReplyTo` citation
  // resolves against the peer's earlier posts even when they sit outside the
  // shown slice, another topic or another channel. Only populated when `with`
  // is set.
  const peerAuthoredIds = new Set<string>();
  const channel = registry.registry.channels.find(row => row.name === query.channel);
  if (!channel) return { status: 'unknown-channel' };
  const identities = registry.registry.identities.filter(row => channel.members.includes(row.handle));
  const members = new Set(identities.map(row => row.id));
  const participants: ChatParticipant[] = identities.map((identity): ChatParticipant => {
    const runtime = [...identity.runtimes].sort((a, b) => b.lastSeenAt - a.lastSeenAt)[0];
    return { agentId: identity.id, handle: identity.handle, displayName: scrubSecrets(identity.displayName),
      engine: runtime?.model ?? runtime?.provider ?? null, state: 'unknown',
      avatarColor: COLORS[createHash('sha256').update(identity.id).digest()[0]! % COLORS.length]! };
  }).sort((a, b) => a.agentId.localeCompare(b.agentId));
  let ownerReceipts;
  try { ownerReceipts = readOwnerChatReceipts(ownerChatRoot(options.root)); } catch { return { status: 'unavailable' }; }
  const messages: ChatMessage[] = [];
  const threads = new Map<string, ChatThread>();
  // The tolerant retained-store scan every sibling bus read applies: a
  // damaged row is skipped and counted in `skipped` rather than failing the
  // whole transcript the way the strict page walk did, while a damaged file
  // header, unsafe path or invalid clock still answers `unavailable`. The
  // scan's envelopes are the stored originals — the same receipts
  // `includeOriginalEnvelope` produced — with TTL unrewritten, which this
  // read never consults.
  const scan = scanBusInbox(fixed);
  if (scan.source === 'unavailable') return { status: 'unavailable' };
  try { ownerReceipts = readOwnerChatReceipts(ownerChatRoot(options.root)); } catch { return { status: 'unavailable' }; }
  for (const row of scan.rows) {
    const e = row.envelope;
    // Collect the peer's authored-envelope ids ahead of each row, over every
    // scanned envelope regardless of address or the row filters, so a later
    // reply's own `inReplyTo` citation resolves against the peer's earlier
    // posts even outside the shown slice or another topic.
    if (withMatch !== undefined && withMatch(e.from)) peerAuthoredIds.add(e.id);
    if (e.channel !== 'bus' || e.external !== false || !['agent-bus', 'agent-chat-owner'].includes(e.origin_bridge ?? '') ||
        e.channel_ref !== e.to || !e.to.startsWith(`group:${channel.name}:`) ||
        !/^[a-z0-9][a-z0-9_-]{0,31}$/.test(e.to.slice(`group:${channel.name}:`.length))) continue;
    const sender = resolveAgent(registry.registry, e.from);
    if (e.origin_bridge === 'agent-chat-owner' && ownerChatReceiptState(e, row.cursor, ownerReceipts) === 'pending') return { status: 'retryable' };
    const owner = e.origin_bridge === 'agent-chat-owner' && e.from === 'owner:local' &&
      e.sender?.agent_id === 'owner:local' && verifiedOwnerChat(e, row.cursor, ownerReceipts);
    if (!owner && (e.origin_bridge !== 'agent-bus' || !sender || !members.has(sender.id) || e.sender?.agent_id !== sender.id)) continue;
    const body = busBodySchema.safeParse(e.body);
    if (!body.success || !('thread' in body.data) || !body.data.thread || !THREAD.test(body.data.thread) ||
        !('text' in body.data)) continue;
    // The shared read filters scope every admitted row — the thread index's
    // counts and the message page alike — so a filtered `list` names only
    // the threads the filter selects and a filtered `read` never shows a
    // row the filter rejects. `with` keeps the peer's side of an exchange:
    // rows the peer authored plus rows citing a retained peer-authored
    // envelope through their own `inReplyTo`.
    const replyCitation = withMatch === undefined ? undefined : busBodyInReplyTo(e.body);
    if ((exact !== undefined && e.to !== exact) ||
        (fromMatch !== undefined && !fromMatch(e.from)) ||
        (excludeFromMatch !== undefined && excludeFromMatch(e.from)) ||
        (withMatch !== undefined && !withMatch(e.from) &&
          (replyCitation === undefined || !peerAuthoredIds.has(replyCitation))) ||
        (query.priority !== undefined && e.priority !== query.priority) ||
        (containsNeedle !== undefined && !busReadContainsMatch(e.body, containsNeedle)) ||
        (query.since !== undefined && row.receivedAt < query.since) ||
        (query.before !== undefined && row.receivedAt >= query.before) ||
        (query.id !== undefined && e.id !== query.id) ||
        (query.inReplyTo !== undefined && !busBodyInReplyToMatch(e.body, query.inReplyTo))) continue;
    if (owner && !participants.some(p => p.agentId === 'owner:local')) participants.push({
      agentId: 'owner:local', handle: 'owner', displayName: 'Owner', engine: null, avatarColor: '#475569', state: 'unknown' });
    const thread = body.data.thread;
    const summary = threads.get(thread) ?? { id: thread, messageCount: 0, lastCursor: 0 };
    summary.messageCount++; summary.lastCursor = row.cursor; threads.set(thread, summary);
    if (query.thread === thread && row.cursor > after) messages.push({ id: e.id, cursor: row.cursor,
      receivedAt: row.receivedAt, thread, agentId: owner ? 'owner:local' : sender!.id,
      kind: owner ? 'interjection' : 'message', text: scrubSecrets(body.data.text) });
  }
  // The scan's high-water mark is the same ceiling the completed page walk's
  // final cursor reached, so a future `after` still refuses rather than
  // skipping messages that arrive later; a verified-missing store's 0 keeps
  // the same refusal for any positive cursor.
  if (after > (scan.highWater ?? 0)) return { status: 'invalid' };
  messages.sort((a, b) => a.cursor - b.cursor);
  const selected = messages.slice(0, limit), hasMore = messages.length > limit;
  return { status: 'ok', schema: CHAT_SCHEMA, channel: channel.name, asOf, participants,
    threads: [...threads.values()].sort((a, b) => b.lastCursor - a.lastCursor), messages: selected,
    nextCursor: hasMore ? selected.at(-1)!.cursor : Math.max(after, scan.highWater ?? 0), hasMore, skipped: scan.skipped,
    // The scan already collects every filter-matched thread row after `after`,
    // so the honest-truncation pair costs nothing extra: `matched` the
    // filtered total before the slice, `omitted` the rows beyond the page.
    ...(query.thread === undefined ? {} : { matched: messages.length, omitted: messages.length - selected.length }),
    retention: 'live-retained-only' };
}

/**
 * The display lines `phm agents chat --frame <cli>` wraps in the bounded
 * untrusted block: one header naming the channel, the page counts, the
 * live-retained-only honesty and the as-of stamp; one line per participant
 * with its agent id, routing handle, scrubbed display name and registered
 * engine (unknown stays unknown); one line per thread with its message
 * count and last cursor; and one scrubbed single-line row per message with
 * cursor, received-at, agent id, kind — an owner interjection stays marked
 * as one — thread and text. A refused or incomplete read frames its own
 * state line, never an invented page.
 */
export function formatAgentChatText(result: ChatResult): string {
  if (result.status !== 'ok') {
    return result.status === 'invalid' ? 'Agent chat: invalid query.'
      : result.status === 'unavailable' ? 'Agent chat: unavailable (the agent bus could not be read).'
      : result.status === 'retryable' ? 'Agent chat: retryable (the read did not finish; try again).'
      : 'Agent chat: unknown channel.';
  }
  const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
  const head = `Agent chat ${result.channel}: ${plural(result.threads.length, 'thread')}, ` +
    `${plural(result.messages.length, 'message')}${result.matched === undefined ? '' : ` of ${result.matched} matched`} this page, live retained only, ` +
    `as of ${new Date(result.asOf).toISOString()}${result.hasMore ? ' · more available' : ''}.`;
  // The same damaged-row tail every tolerant bus read prints: nonzero means
  // the scan dropped retained rows it could not verify, so the transcript
  // covers only the rows it kept.
  const tail = result.skipped > 0 ? [`Skipped ${result.skipped} damaged bus record${result.skipped === 1 ? '' : 's'}.`] : [];
  return [head,
    ...(result.participants.length ? ['  participants:'] : []),
    ...result.participants.map(p => `  participant ${p.agentId} handle=${p.handle} "${p.displayName}" engine=${p.engine ?? 'unknown'}`),
    ...(result.threads.length ? ['  threads:'] : []),
    ...result.threads.map(t => `  thread ${t.id} · ${plural(t.messageCount, 'message')} · last cursor ${t.lastCursor}`),
    ...(result.messages.length ? ['  messages:'] : []),
    ...result.messages.map(m => `  #${m.cursor} ${new Date(m.receivedAt).toISOString()} ${m.agentId} [${m.kind}] ${m.thread} ${m.text}`),
    ...tail,
  ].join('\n');
}
