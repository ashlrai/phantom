import type { FeedItem } from '../fleet-events/fleet-events-model.js';

// Same header shape as comms-sender.ts ("<from> -> <to> [P<n>] <body>"), kept local on purpose.
const HEAD = /^(\S+) -> (\S+)(?: \[P\d{1,3}\])?(?: |$)/;
const MAX_SCAN = 512;
const BROADCAST = new Set(['*', 'all', 'fleet', 'broadcast']);
const ME = 'mason';

export interface AwaitingReply { ids: Set<string>; count: number; text: string | null }

/** Mason's bus messages that no later row answers. Pure, order-independent, never throws. */
export function awaitingReply(items: readonly FeedItem[]): AwaitingReply {
  const ids = new Set<string>();
  try {
    const mine: Array<{ id: string; at: number; to: string }> = [];
    const latestFrom = new Map<string, number>(); // latest reply time to Mason, per sender
    let latestAny = -Infinity;
    for (const item of items) {
      const m = typeof item?.text === 'string' ? HEAD.exec(item.text.slice(0, MAX_SCAN)) : null;
      if (!m) continue;
      const from = m[1]!.toLowerCase();
      const to = m[2]!.toLowerCase();
      const at = Date.parse(item.at);
      if (Number.isNaN(at)) continue;
      if (from === ME) { mine.push({ id: item.id, at, to }); continue; }
      if (to !== ME) continue;
      if (at > (latestFrom.get(from) ?? -Infinity)) latestFrom.set(from, at);
      if (at > latestAny) latestAny = at;
    }
    for (const row of mine) {
      const reply = BROADCAST.has(row.to) ? latestAny : latestFrom.get(row.to) ?? -Infinity;
      if (!(reply > row.at)) ids.add(row.id);
    }
  } catch {
    ids.clear();
  }
  const count = ids.size;
  const text = count === 0 ? null : count === 1 ? '1 of your messages has no reply yet' : `${count} of your messages have no reply yet`;
  return { ids, count, text };
}
