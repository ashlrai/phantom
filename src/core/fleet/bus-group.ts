/** Group rooms are a convention over the local durable bus, not an identity boundary. */
import { appendBusInbox, BUS_INBOX_MAX_MESSAGES, BUS_INBOX_MAX_READ, scanBusInboxPage, type BusInboxOptions, type BusInboxReceipt } from './bus-inbox.js';
import type { BusJsonValue, BusPriority } from './bus-envelope.js';

const NAME = /^[a-z0-9](?:[a-z0-9_-]{0,31})$/;
const MEMBER = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
export const GROUP_PRESENCE_TTL_MS = 5 * 60_000;

/** A room and topic are separate bounded namespace components, not paths. */
export function groupAddress(room: string, topic: string): string {
  if (!NAME.test(room) || !NAME.test(topic)) throw new Error('Invalid room or topic');
  return `group:${room}:${topic}`;
}

/**
 * The topic component of a well-formed `group:<room>:<topic>` routing label —
 * the two-component grammar `groupAddress` writes, room and topic each under
 * the room rule — or null for any other label. Envelope `to` values carry raw
 * routing labels, so this parse is what the `--topic` read filters match on:
 * a bare `group:<room>`, a deeper label, an agent address and a malformed room
 * or topic all resolve to null and never match. The same rule
 * `phm agents bus work next --topic` and `phm comms bus next --topic` apply.
 */
export function groupAddressTopicOf(to: string): string | null {
  if (!to.startsWith('group:')) return null;
  const sep = to.indexOf(':', 'group:'.length);
  if (sep < 0) return null;
  const room = to.slice('group:'.length, sep);
  const topic = to.slice(sep + 1);
  return NAME.test(room) && NAME.test(topic) ? topic : null;
}

export function publishGroupMessage(input: {
  room: string; topic: string; id: string; from: string; body: BusJsonValue;
  ttl: number; priority?: BusPriority;
}, options: BusInboxOptions = {}) {
  let to: string;
  try { to = groupAddress(input.room, input.topic); } catch { return { status: 'invalid' as const }; }
  return appendBusInbox({ id: input.id, from: input.from, to, priority: input.priority ?? 'P2', ttl: input.ttl,
    body: { kind: 'group.message', value: input.body } }, options);
}

/** Presence is an expiring observation, never proof of identity or authorization. */
export function publishGroupPresence(input: {
  room: string; topic: string; id: string; member: string; state: 'online' | 'offline';
}, options: BusInboxOptions = {}) {
  let to: string;
  try { to = groupAddress(input.room, input.topic); } catch { return { status: 'invalid' as const }; }
  if (!MEMBER.test(input.member) || !['online', 'offline'].includes(input.state)) return { status: 'invalid' as const };
  return appendBusInbox({ id: input.id, from: input.member, to, priority: 'P3', ttl: GROUP_PRESENCE_TTL_MS,
    body: { kind: 'group.presence', state: input.state } }, options);
}

/**
 * A `group.presence` body is an observation with its own read (`groupPresence`),
 * never mail or a work-board request: the curated agent-facing projections
 * (inbox, conversations, messages-on-map, fleet edges, work board) exclude it
 * while the raw retained reads — `subscribeGroup`, `comms bus group read`,
 * `bus show`, `phm messages` — keep it.
 */
export function isGroupPresenceBody(body: unknown): boolean {
  return body !== null && typeof body === 'object' && !Array.isArray(body) &&
    (body as Record<string, unknown>).kind === 'group.presence';
}

/**
 * One page of a subscription. Advance using nextCursor even when no rows match.
 * `match` narrows the admitted room rows through the caller's predicate — the
 * same hook `readBusWakes` exposes — so `comms bus group read` applies the
 * shared bus page filters without this transport primitive importing the
 * filter module. The room/topic address check always applies first; a row
 * outside the address never reaches `match`, and filters never fabricate rows.
 * The page comes from the tolerant `scanBusInboxPage`: a damaged retained row
 * is skipped and counted in the page's `skipped` rather than failing the whole
 * subscription the way the strict paged read did.
 */
export function subscribeGroup(room: string, topic: string, after: number, limit: number, options: BusInboxOptions = {},
  match?: (row: BusInboxReceipt) => boolean) {
  let address: string;
  try { address = groupAddress(room, topic); } catch { return { status: 'invalid' as const }; }
  const page = scanBusInboxPage(after, limit, options);
  if (page.status !== 'ok') return page;
  return { ...page, messages: page.messages.filter(row => row.envelope.to === address && (match === undefined || match(row))) };
}

/** The same bounded page-walk `countBusPageMatches` applies — a filtered total is a floor the store's own record cap bounds. */
export const GROUP_MATCH_SCAN_PAGES = Math.ceil(BUS_INBOX_MAX_MESSAGES / BUS_INBOX_MAX_READ) + 1;

export type GroupMatchCount =
  | { status: 'ok'; matched: number; skipped?: number }
  | { status: 'invalid' | 'unavailable' | 'retryable' | 'full' | 'conflict' };

/**
 * The true filtered total `subscribeGroup`'s page cannot report on its own:
 * every live retained receipt after `after` addressed to `group:<room>:<topic>`
 * that the caller's `match` predicate also keeps, counted by the same page
 * walk `countBusPageMatches` runs. The room+topic address check
 * `subscribeGroup` applies first stays first here, so a row outside the room
 * never reaches `match`, and filters never fabricate rows. A store read that
 * fails mid-scan answers its own status — the caller reports `matched`
 * unknown, never an invented count. `skipped` is the damaged-row count the
 * count's last page scan proved — the same store-wide figure every
 * `scanBusInboxPage` ok page carries, kept from the freshest scan of the
 * walk exactly as `groupPresence`'s fold reports it — and stays absent when
 * the injected lister never proves coverage.
 */
export function countGroupMatches(room: string, topic: string, after: number,
  match: ((row: BusInboxReceipt) => boolean) | undefined,
  options: BusInboxOptions = {}, list: typeof scanBusInboxPage = scanBusInboxPage): GroupMatchCount {
  let address: string;
  try { address = groupAddress(room, topic); } catch { return { status: 'invalid' }; }
  let cursor = after, matched = 0, skipped: number | undefined;
  for (let index = 0; index < GROUP_MATCH_SCAN_PAGES; index += 1) {
    const page = list(cursor, BUS_INBOX_MAX_READ, options);
    if (page.status !== 'ok') return { status: page.status };
    skipped = page.skipped ?? skipped;
    for (const row of page.messages) {
      if (row.envelope.to === address && (match === undefined || match(row))) matched += 1;
    }
    if (page.nextCursor <= cursor) break;
    cursor = page.nextCursor;
  }
  return { status: 'ok', matched, ...(skipped === undefined ? {} : { skipped }) };
}

/**
 * Fold all live presence observations in cursor order; callers must handle
 * failures. The read clock freezes once for the whole fold — every page
 * evaluates TTL against the same `now`, so a member observed online on an
 * early page cannot expire mid-scan — and the ok result reports `asOf`, the
 * same read-time stamp every other bus read carries, so a consumer can tell
 * how fresh the fold is without guessing from the newest `receivedAt`.
 * The fold reads through `subscribeGroup`'s tolerant page, so a damaged
 * retained row never fails the whole fold; `skipped` reports the damaged-row
 * count the fold's last page scan proved — the same coverage every other bus
 * read reports.
 */
export function groupPresence(room: string, topic: string, options: BusInboxOptions = {}) {
  const now = (options.now ?? Date.now)();
  const members = new Map<string, { member: string; state: 'online' | 'offline'; receivedAt: number }>();
  let cursor = 0, skipped = 0;
  for (;;) {
    const page = subscribeGroup(room, topic, cursor, 100, { ...options, now: () => now });
    if (page.status !== 'ok') return { status: page.status };
    skipped = page.skipped ?? skipped;
    for (const row of page.messages) {
      const body = row.envelope.body;
      if (body && typeof body === 'object' && !Array.isArray(body) && body.kind === 'group.presence' &&
          (body.state === 'online' || body.state === 'offline') && row.envelope.ttl <= GROUP_PRESENCE_TTL_MS && MEMBER.test(row.envelope.from)) {
        members.set(row.envelope.from, { member: row.envelope.from, state: body.state, receivedAt: row.receivedAt });
      }
    }
    if (page.nextCursor === cursor) break;
    cursor = page.nextCursor;
  }
  return { status: 'ok' as const, asOf: new Date(now).toISOString(), skipped,
    members: [...members.values()].filter(member => member.state === 'online') };
}
