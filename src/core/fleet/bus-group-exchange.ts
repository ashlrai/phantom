/**
 * The `group read --with` exchange read — the room analog of every other bus
 * read's `--with`, since a `group:<room>:<topic>` subscription has no
 * addressed agent for the pairwise `to`↔peer rule `comms bus read --with`
 * applies. A row matches when the peer authored it under any registered
 * label, or when its body cites through its own `inReplyTo` field an
 * envelope id the peer authored earlier in the scan — the same rule
 * `agents bus channel read --with` applies to a room transcript. The peer's
 * authored-envelope ids collect across every live retained receipt in
 * cursor order, including rows `after` already paginated past, ahead of
 * each row — the same whole-scan collection the channel read runs — so a
 * reply resolves its citation even when the cited post sits before the
 * resume cursor, outside the shown slice, another topic or another room;
 * an expired, never-retained or forward citation, a `replyTo` alias and a
 * substring never match. The peer ref resolves through the agent identity
 * registry exactly like the sender filters — an unresolvable ref or an
 * unreadable registry keeps exact-label matching, so unknown identity
 * state never widens the page. Like `subscribeGroup`, the caller's `match`
 * predicate narrows the shown rows, never the scan: `nextCursor` still
 * resumes over every scanned record and filters never fabricate rows. The
 * page comes from the same tolerant `scanBusInbox` snapshot
 * `scanBusInboxPage` reads, so a damaged retained row is skipped and
 * counted in `skipped` rather than failing the whole exchange read.
 */
import { agentRefAddressMatcher, readAgentRegistry } from '../agents/bus-identity.js';
import { busBodyInReplyTo } from '../agents/bus-unified.js';
import { groupAddress, GROUP_MATCH_SCAN_PAGES, type GroupMatchCount } from './bus-group.js';
import { BUS_INBOX_MAX_READ, scanBusInbox, scanBusInboxPage, type BusInboxOptions, type BusInboxPage, type BusInboxReadOptions, type BusInboxReceipt } from './bus-inbox.js';

/** The peer ref resolved once per read; an unreadable registry keeps exact-label matching. */
function groupExchangePeerMatcher(peer: string, options: BusInboxOptions): (value: string) => boolean {
  const read = readAgentRegistry({ root: options.root });
  return agentRefAddressMatcher(peer, read.status === 'ok' ? read.registry : undefined);
}

/**
 * One page of a `group:<room>:<topic>` subscription narrowed to the peer
 * exchange: every live retained receipt keeps contributing its authored id
 * to `peerAuthoredIds` before the address check, across the whole scan —
 * including rows `after` already paginated past — so a later row's
 * `inReplyTo` citation resolves against the peer's earlier posts wherever
 * they were addressed and whenever they were consumed. The room+topic
 * address check applies before `match` exactly as `subscribeGroup` does —
 * a row outside the address never reaches the predicate — and the
 * exchange rule composes conjunctively with it.
 *
 * The page contract is `scanBusInboxPage`'s verbatim: `limit` counts
 * scanned live records before filtering, `nextCursor` resumes on the
 * limit-th scanned receipt's cursor or settles on the store high-water
 * mark, `skipped` is the store-wide damaged-row coverage the snapshot
 * proved, and the per-row `ttl` rewrite plus `originalEnvelope` attachment
 * match what the paged read emits — so the exchange read can never
 * disagree with the plain subscription about what a page is.
 */
export function subscribeGroupExchange(room: string, topic: string, peer: string,
  after: number, limit: number, options: BusInboxReadOptions = {},
  match?: (row: BusInboxReceipt) => boolean): BusInboxPage {
  let address: string;
  try { address = groupAddress(room, topic); } catch { return { status: 'invalid' }; }
  if (!Number.isSafeInteger(after) || after < 0 ||
      !Number.isSafeInteger(limit) || limit < 1 || limit > BUS_INBOX_MAX_READ) {
    return { status: 'invalid' };
  }
  const peerMatch = groupExchangePeerMatcher(peer, options);
  let now: number;
  try { now = (options.now ?? Date.now)(); } catch { return { status: 'invalid' }; }
  if (!Number.isSafeInteger(now) || now < 0) return { status: 'invalid' };
  const scan = scanBusInbox({ root: options.root, now: () => now });
  if (scan.source === 'unavailable') return { status: 'unavailable' };
  const highWater = scan.highWater ?? 0;
  if (after > highWater) return { status: 'invalid' };
  const peerAuthoredIds = new Set<string>();
  const messages: BusInboxReceipt[] = [];
  let scanned = 0, nextCursor = after;
  for (const row of scan.rows) {
    // The peer's authored ids collect ahead of each row in cursor order —
    // including rows `after` already paginated past — so a reply resolves
    // its citation only against the peer's earlier posts, never a forward
    // one, exactly the rule `agents bus channel read --with` applies.
    if (peerMatch(row.envelope.from)) peerAuthoredIds.add(row.envelope.id);
    if (row.cursor <= after) continue;
    nextCursor = row.cursor;
    scanned += 1;
    const elapsed = Math.max(0, now - row.receivedAt);
    const receipt: BusInboxReceipt = { cursor: row.cursor, receivedAt: row.receivedAt,
      envelope: { ...row.envelope, ttl: row.envelope.ttl - elapsed } };
    if (options.includeOriginalEnvelope) receipt.originalEnvelope = row.envelope;
    const citation = busBodyInReplyTo(receipt.envelope.body);
    if (receipt.envelope.to === address && (match === undefined || match(receipt)) &&
      (peerMatch(receipt.envelope.from) || (citation !== undefined && peerAuthoredIds.has(citation)))) {
      messages.push(receipt);
    }
    if (scanned === limit) break;
  }
  // Same end-of-history settle as `scanBusInboxPage`: a drained scan lands
  // the resume cursor on the high-water mark, never on a dead cursor.
  if (scanned < limit) nextCursor = Math.max(nextCursor, highWater);
  return { status: 'ok', messages, nextCursor, skipped: scan.skipped };
}

/**
 * The `subscribeGroupExchange` counterpart of `countGroupMatches`: the true
 * filtered total across every live retained receipt after `after` addressed
 * to `group:<room>:<topic>` that the same exchange rule keeps, counted by
 * the same bounded page walk. Peer-authored ids collect across the whole
 * retained scan in cursor order — a seed walk covers the rows `after`
 * already paginated past, then the count walk collects forward — so a
 * citation resolves against the peer's earlier posts anywhere in the
 * retained history, the same verdict the page read reaches. A store read
 * that fails mid-scan answers its own status — the caller reports
 * `matched` unknown, never an invented count. `skipped` is the
 * damaged-row count the count's last page scan proved — the same
 * store-wide figure every `scanBusInboxPage` ok page carries, kept from
 * the freshest scan of the walk exactly as `groupPresence`'s fold reports
 * it — and stays absent when the injected lister never proves coverage.
 */
export function countGroupExchangeMatches(room: string, topic: string, peer: string, after: number,
  match: ((row: BusInboxReceipt) => boolean) | undefined,
  options: BusInboxOptions = {}, list: typeof scanBusInboxPage = scanBusInboxPage): GroupMatchCount {
  let address: string;
  try { address = groupAddress(room, topic); } catch { return { status: 'invalid' }; }
  const peerMatch = groupExchangePeerMatcher(peer, options);
  const peerAuthoredIds = new Set<string>();
  let skipped: number | undefined;
  // The history half of the peer-id set: every peer-authored live receipt
  // at or below `after`, which the count walk below never revisits. The
  // same injected lister pages it, so a caller's store seam stays uniform;
  // rows arrive in cursor order, so the first row past `after` ends the
  // seed — later pages can hold nothing it still needs.
  let seedCursor = 0;
  seed: for (let index = 0; index < GROUP_MATCH_SCAN_PAGES; index += 1) {
    const page = list(seedCursor, BUS_INBOX_MAX_READ, options);
    if (page.status !== 'ok') return { status: page.status };
    skipped = page.skipped ?? skipped;
    for (const row of page.messages) {
      if (row.cursor > after) break seed;
      if (peerMatch(row.envelope.from)) peerAuthoredIds.add(row.envelope.id);
    }
    if (page.nextCursor <= seedCursor) break;
    seedCursor = page.nextCursor;
  }
  let cursor = after, matched = 0;
  for (let index = 0; index < GROUP_MATCH_SCAN_PAGES; index += 1) {
    const page = list(cursor, BUS_INBOX_MAX_READ, options);
    if (page.status !== 'ok') return { status: page.status };
    skipped = page.skipped ?? skipped;
    for (const row of page.messages) {
      const envelope = row.envelope;
      if (peerMatch(envelope.from)) peerAuthoredIds.add(envelope.id);
      const citation = busBodyInReplyTo(envelope.body);
      if (envelope.to === address && (match === undefined || match(row)) &&
        (peerMatch(envelope.from) || (citation !== undefined && peerAuthoredIds.has(citation)))) {
        matched += 1;
      }
    }
    if (page.nextCursor <= cursor) break;
    cursor = page.nextCursor;
  }
  return { status: 'ok', matched, ...(skipped === undefined ? {} : { skipped }) };
}
