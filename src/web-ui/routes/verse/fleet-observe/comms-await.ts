import type { BusFeedItem } from '../fleet-events/bus-feed-items.js';
import { matchCommsHeader } from './comms-sender.js';

const BROADCAST = new Set(['*', 'all', 'fleet', 'broadcast', 'leaders']);
const ME = 'mason';

export interface AwaitingReply { ids: Set<string>; count: number; text: string | null }

/** Mason's bus messages that no later row answers. Cited replies use receipt order, uncited replies use event time. */
export function awaitingReply(items: readonly BusFeedItem[]): AwaitingReply {
  const mine = new Map<string, { at: number; to: string; cursor?: number }>();
  const cited: Array<{ id: string; from: string; cursor: number }> = [];
  const latestFrom = new Map<string, number>();
  let latestAny = -Infinity;
  for (const item of items) {
    const header = matchCommsHeader(item?.text);
    if (!header) continue;
    const from = header[1]!.toLowerCase();
    const to = header[2]!.toLowerCase();
    const at = Date.parse(item.at);
    if (from === ME) {
      if (Number.isFinite(at)) mine.set(item.id, { at, to, cursor: item.receipt?.cursor });
      continue;
    }
    if (to !== ME) continue;
    if (item.receipt?.replyToId) {
      cited.push({ id: `bus:${item.receipt.replyToId}`, from, cursor: item.receipt.cursor });
    } else if (Number.isFinite(at)) {
      latestFrom.set(from, Math.max(latestFrom.get(from) ?? -Infinity, at));
      latestAny = Math.max(latestAny, at);
    }
  }
  for (const reply of cited) {
    const row = mine.get(reply.id);
    if (row?.cursor !== undefined && reply.cursor > row.cursor && (row.to === reply.from || BROADCAST.has(row.to))) {
      mine.delete(reply.id);
    }
  }
  const ids = new Set<string>();
  for (const [id, row] of mine) {
    const latest = BROADCAST.has(row.to) ? latestAny : latestFrom.get(row.to) ?? -Infinity;
    if (latest <= row.at) ids.add(id);
  }
  const count = ids.size;
  const text = count === 0 ? null : count === 1 ? '1 of your messages has no reply yet' : `${count} of your messages have no reply yet`;
  return { ids, count, text };
}
