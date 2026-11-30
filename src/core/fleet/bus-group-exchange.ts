/**
 * The `group read --with` exchange read — the room analog of every other bus
 * read's `--with`, since a `group:<room>:<topic>` subscription has no
 * addressed agent for the pairwise `to`↔peer rule `comms bus read --with`
 * applies. A row matches when the peer authored it under any registered
 * label, or when its body cites through its own `inReplyTo` field an
 * envelope id the peer authored earlier in the scan — the same rule
 * `agents bus channel read --with` applies to a room transcript. The peer's
 * authored-envelope ids collect across every scanned live receipt regardless
 * of address or the row filters, ahead of each row, so a reply resolves its
 * citation even when the cited post sits outside the shown slice, another
 * topic or another room; an expired, never-retained or forward citation, a
 * `replyTo` alias and a substring never match. The peer ref resolves through
 * the agent identity registry exactly like the sender filters — an
 * unresolvable ref or an unreadable registry keeps exact-label matching, so
 * unknown identity state never widens the page. Like `subscribeGroup`, the
 * caller's `match` predicate narrows the shown rows, never the scan:
 * `nextCursor` still resumes over every scanned record and filters never
 * fabricate rows. The page comes from the tolerant `scanBusInboxPage`, so a
 * damaged retained row is skipped and counted in `skipped` rather than
 * failing the whole exchange read.
 */
import { agentRefAddressMatcher, readAgentRegistry } from '../agents/bus-identity.js';
import { busBodyInReplyTo } from '../agents/bus-unified.js';
import { groupAddress, GROUP_MATCH_SCAN_PAGES, type GroupMatchCount } from './bus-group.js';
import { BUS_INBOX_MAX_READ, scanBusInboxPage, type BusInboxOptions, type BusInboxPage, type BusInboxReceipt } from './bus-inbox.js';

/** The peer ref resolved once per read; an unreadable registry keeps exact-label matching. */
function groupExchangePeerMatcher(peer: string, options: BusInboxOptions): (value: string) => boolean {
  const read = readAgentRegistry({ root: options.root });
  return agentRefAddressMatcher(peer, read.status === 'ok' ? read.registry : undefined);
}

/**
 * One page of a `group:<room>:<topic>` subscription narrowed to the peer
 * exchange: every scanned live receipt keeps contributing its authored id to
 * `peerAuthoredIds` before the address check, so a later row's `inReplyTo`
 * citation resolves against the peer's earlier posts wherever they were
 * addressed. The room+topic address check applies before `match` exactly as
 * `subscribeGroup` does — a row outside the address never reaches the
 * predicate — and the exchange rule composes conjunctively with it.
 */
export function subscribeGroupExchange(room: string, topic: string, peer: string,
  after: number, limit: number, options: BusInboxOptions = {},
  match?: (row: BusInboxReceipt) => boolean): BusInboxPage {
  let address: string;
  try { address = groupAddress(room, topic); } catch { return { status: 'invalid' }; }
  const peerMatch = groupExchangePeerMatcher(peer, options);
  const page = scanBusInboxPage(after, limit, options);
  if (page.status !== 'ok') return page;
  const peerAuthoredIds = new Set<string>();
  const messages: BusInboxReceipt[] = [];
  for (const row of page.messages) {
    const envelope = row.envelope;
    if (peerMatch(envelope.from)) peerAuthoredIds.add(envelope.id);
    const citation = busBodyInReplyTo(envelope.body);
    if (envelope.to === address && (match === undefined || match(row)) &&
      (peerMatch(envelope.from) || (citation !== undefined && peerAuthoredIds.has(citation)))) {
      messages.push(row);
    }
  }
  return { ...page, messages };
}

/**
 * The `subscribeGroupExchange` counterpart of `countGroupMatches`: the true
 * filtered total across every live retained receipt after `after` addressed
 * to `group:<room>:<topic>` that the same exchange rule keeps, counted by
 * the same bounded page walk. Peer-authored ids collect across the whole
 * walk in cursor order, so a citation resolves against the peer's earlier
 * posts anywhere in the retained scan. A store read that fails mid-scan
 * answers its own status — the caller reports `matched` unknown, never an
 * invented count. `skipped` is the damaged-row count the count's last page
 * scan proved — the same store-wide figure every `scanBusInboxPage` ok page
 * carries, kept from the freshest scan of the walk exactly as
 * `groupPresence`'s fold reports it — and stays absent when the injected
 * lister never proves coverage.
 */
export function countGroupExchangeMatches(room: string, topic: string, peer: string, after: number,
  match: ((row: BusInboxReceipt) => boolean) | undefined,
  options: BusInboxOptions = {}, list: typeof scanBusInboxPage = scanBusInboxPage): GroupMatchCount {
  let address: string;
  try { address = groupAddress(room, topic); } catch { return { status: 'invalid' }; }
  const peerMatch = groupExchangePeerMatcher(peer, options);
  const peerAuthoredIds = new Set<string>();
  let cursor = after, matched = 0, skipped: number | undefined;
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
