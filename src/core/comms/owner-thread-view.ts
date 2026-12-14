import type { OwnerChannel } from './leader-mailbox.js';
import type { OwnerThreadMessage } from './owner-thread.js';

/** Optional read slice for `readOwnerThread`: one channel, one direction, a recorded-time window, a text needle and/or one reply exchange. */
export interface OwnerThreadReadFilter {
  /** Keep only messages recorded on this channel. */
  channel?: OwnerChannel;
  /** Keep only messages in this direction — what the owner sent (`inbound`) or what we answered (`outbound`). */
  direction?: OwnerThreadMessage['direction'];
  /** Epoch ms; keeps messages whose `at` parses at or after it. An unparseable `at` never satisfies a `since` filter. */
  since?: number;
  /**
   * Epoch ms; keeps messages whose `at` parses strictly before it — the
   * exclusive recorded-time ceiling that pairs with `since`'s inclusive
   * floor, the same `[since, before)` window every other comms and bus
   * read applies. Named `beforeAt` rather than `before` because the
   * archive page already spends `before` on its seq cursor. An
   * unparseable `at` never satisfies a `beforeAt` filter.
   */
  beforeAt?: number;
  /**
   * Case-insensitive substring over the stored message text, whitespace
   * collapsed on both sides — the same `--contains` rule every other comms
   * and bus read applies. This is the only text search the thread offers:
   * iMessage bodies are redacted on the bus mirror, so the private thread is
   * the one place they can be found.
   */
  contains?: string;
  /**
   * Keep only the exchange rooted at one message key: the message carrying
   * that `idempotencyKey` plus every recorded reply whose `replyTo` cites it —
   * the same key `send-owner --reply-to` takes, so "what did we already say
   * about this inbound" is one filtered read across every channel the reply
   * fanned out to. An outbound key matches only the message carrying it (no
   * `replyTo` ever cites an outbound key), and a key nothing carries is an
   * honest empty slice.
   */
  replyTo?: string;
  /**
   * Keep only live inbound messages no recorded outbound reply cites — the
   * awaiting-reply mark this read reports, applied as a slice so "what is
   * the owner still waiting on" is one filtered read composing with every
   * other dimension. It is inherently inbound-only and live-window-only:
   * archived messages are outside the awaiting window by contract, so
   * `readOwnerThreadHistory` answers an awaiting page honestly empty.
   */
  awaiting?: boolean;
  /**
   * Keep only live outbound recorded replies (`replyTo` set, `fanout`
   * declared) with at least one fanout destination delivery evidence cannot
   * confirm — the same set `readOwnerUndeliveredReplies` reports and this
   * read's `undeliveredReplies` mark lists, applied as a slice so "which
   * replies still have not landed on every channel" is one filtered read
   * composing with every other dimension. It is inherently outbound-only
   * and live-window-only: archived messages are outside the undelivered
   * window by contract, so `readOwnerThreadHistory` answers an undelivered
   * page honestly empty, and it is disjoint with `awaiting` — both
   * together is an honest empty slice.
   */
  undelivered?: boolean;
  /**
   * Keep only live messages whose bus-mirror post is still owed — the same
   * set `readOwnerMirrorPending` itemizes and this read's `mirrorPending`
   * mark lists, applied as a slice so "which owner traffic the fleet's bus
   * reads cannot see" is one filtered read composing with every other
   * dimension, the itemized answer `phm comms diagnose`'s
   * `owner-mirror-debt` leg points at. It is inherently live-window-only:
   * a `pendingMirror` key whose message already rotated to the archives
   * resolves `message: null` there and is dropped unposted by the next
   * thread write, so `readOwnerThreadHistory` answers a mirror-pending
   * page honestly empty.
   */
  mirrorPending?: boolean;
}

/**
 * The one slice predicate the live `readOwnerThread` view and the archive
 * `readOwnerThreadHistory` read share: a message stays when it passes every
 * supplied dimension — its recorded channel, its direction, the `since`
 * recorded-time floor and `beforeAt` recorded-time ceiling (an unparseable
 * `at` never satisfies either bound) and the
 * `contains` needle as a case-insensitive substring over the stored text
 * with whitespace collapsed on both sides, and `replyTo` the one-key
 * exchange — the message carrying that `idempotencyKey` plus every reply
 * citing it. Exported so the archived pages
 * `phm fleet owner-history` and `fleet_owner_history` apply the identical
 * rule `phm comms thread` does — the two reads can never disagree about
 * what a filter keeps.
 */
export function ownerThreadViewPredicate(filter?: OwnerThreadReadFilter): (message: OwnerThreadMessage) => boolean {
  const needle = filter?.contains === undefined ? undefined
    : filter.contains.toLowerCase().replace(/\s+/g, ' ').trim();
  return message => {
    if (filter?.channel !== undefined && message.channel !== filter.channel) return false;
    if (filter?.direction !== undefined && message.direction !== filter.direction) return false;
    if (filter?.replyTo !== undefined && message.idempotencyKey !== filter.replyTo && message.replyTo !== filter.replyTo) return false;
    if (filter?.since !== undefined) {
      const at = Date.parse(message.at);
      if (!Number.isFinite(at) || at < filter.since) return false;
    }
    if (filter?.beforeAt !== undefined) {
      const at = Date.parse(message.at);
      if (!Number.isFinite(at) || at >= filter.beforeAt) return false;
    }
    if (needle !== undefined && needle !== '' &&
        !message.text.toLowerCase().replace(/\s+/g, ' ').includes(needle)) return false;
    return true;
  };
}
