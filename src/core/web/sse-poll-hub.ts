/**
 * sse-poll-hub.ts — ONE shared poll behind every open `/api/events` stream.
 *
 * WHY: each SSE connection used to own a 1.5 s setInterval that re-read the
 * run/swarm/inbox/daemon projections, deep-scrubbed the full dashboard
 * snapshot through sanitizePublicJson, and JSON-serialised it — per client,
 * per tick, whether or not anything had changed. The desktop keeps several
 * console windows and panes connected for hours, so that work multiplied by
 * the client count (measured: ~46 KB snapshot frame per client per tick on
 * an EMPTY home; it grows with the fleet). Every frame also made the web
 * console invalidate ~15 cached queries, so each unchanged tick turned into a
 * burst of follow-up HTTP reads from every client.
 *
 * The hub keeps the wire format and the event names, and changes only WHEN
 * work happens:
 *   - one timer per hub, however many subscribers; with no subscriber the
 *     timer is stopped (idle = no polling at all);
 *   - one poll per due tick over the UNION of the subscribers' topics, each
 *     frame sanitised and serialised once and shared by every subscriber;
 *   - a frame identical to the last one a subscriber received (volatile
 *     `observedAt` stamps ignored) is not re-sent, except once every
 *     `quietResendMs` so slow periodic refreshes riding these events keep
 *     happening;
 *   - when a poll changes nothing (or its reads fail) the poll interval
 *     doubles up to `maxIntervalMs`; any change, a new subscriber, or
 *     `requestPoll({ reset: true })` (after a mutation) returns to `baseMs`.
 * The cheap per-subscriber checks (`tick`) still run every `baseMs`.
 */

export interface SsePollFrame<T extends string = string> {
  /** Subscription group the frame belongs to (`?topics=`). */
  topic: T;
  /** SSE event name. */
  event: string;
  payload: unknown;
}

export interface SsePollSubscriber<T extends string = string> {
  readonly topics: ReadonlySet<T>;
  /** Write one serialised frame. False when not written (closed or backpressured). */
  write(frame: string): boolean;
  /** Cheap per-subscriber checks, run on every base tick. Must not throw. */
  tick?(): void;
}

export interface SsePollHubOptions<T extends string = string> {
  /** Base cadence (cheap ticks, and the fastest poll). */
  baseMs: number;
  /** Slowest poll cadence reached by doubling while nothing changes. */
  maxIntervalMs: number;
  /** An unchanged frame is re-sent to a subscriber at most this often. */
  quietResendMs: number;
  /**
   * Produce the frames for the union of subscribed topics, handing each to
   * `emit` as soon as it is ready (a slow snapshot must not hold back the
   * cheap frames before it). Rejection = degraded poll.
   */
  poll(topics: ReadonlySet<T>, emit: (frame: SsePollFrame<T>) => void): Promise<void>;
  /** Serialise one frame (sanitising included). A throw drops that frame. */
  serialize(frame: SsePollFrame<T>): string;
  /** Called once when the last subscriber leaves. */
  onIdle?(): void;
  /** Clock; default Date.now (fake-timer friendly). */
  now?: () => number;
}

export interface SsePollHubStats {
  polls: number;
  /** Current poll interval in ms. */
  intervalMs: number;
  subscribers: number;
  /** Frame writes skipped because the subscriber already had that frame. */
  suppressed: number;
}

export interface SsePollHub<T extends string = string> {
  subscribe(subscriber: SsePollSubscriber<T>): () => void;
  /** Poll at the next opportunity; `reset` also drops the idle backoff. */
  requestPoll(opts?: { reset?: boolean; immediate?: boolean }): void;
  stats(): SsePollHubStats;
  /** Drop every subscriber and stop the timer. */
  close(): void;
}

interface SubscriberState {
  /** event → last frame signature this subscriber was sent, and when. */
  sent: Map<string, { sig: string; at: number }>;
}

/** Volatile read stamps that must not make an otherwise identical frame "new". */
const VOLATILE_STAMP_RE = /"observedAt":"[^"]*"/g;

/** Change signature of a serialised frame. Exported for tests. */
export function ssePollFrameSignature(frame: string): string {
  return frame.replace(VOLATILE_STAMP_RE, '');
}

export function createSsePollHub<T extends string>(options: SsePollHubOptions<T>): SsePollHub<T> {
  const now = options.now ?? (() => Date.now());
  const baseMs = Math.max(1, options.baseMs);
  const maxIntervalMs = Math.max(baseMs, options.maxIntervalMs);
  const subscribers = new Map<SsePollSubscriber<T>, SubscriberState>();
  /** event → signature of the last poll's frame, for change detection. */
  const lastSig = new Map<string, string>();
  let timer: ReturnType<typeof setInterval> | null = null;
  let intervalMs = baseMs;
  let nextPollAt = 0;
  let inFlight = false;
  let pending = false;
  let polls = 0;
  let suppressed = 0;

  function unionTopics(): Set<T> {
    const union = new Set<T>();
    for (const sub of subscribers.keys()) for (const topic of sub.topics) union.add(topic);
    return union;
  }

  function tick(): void {
    for (const sub of [...subscribers.keys()]) {
      try { sub.tick?.(); } catch { /* one broken stream must not starve the rest */ }
    }
    if (now() >= nextPollAt) void runPoll();
  }

  async function runPoll(): Promise<void> {
    if (subscribers.size === 0) return;
    if (inFlight) { pending = true; return; }
    inFlight = true;
    pending = false;
    polls++;
    let failed = false;
    let changed = false;
    const emit = (frame: SsePollFrame<T>): void => {
      let text: string;
      try { text = options.serialize(frame); } catch { return; }
      const sig = ssePollFrameSignature(text);
      if (lastSig.get(frame.event) !== sig) changed = true;
      lastSig.set(frame.event, sig);
      const at = now();
      for (const [sub, state] of [...subscribers]) {
        if (!subscribers.has(sub) || !sub.topics.has(frame.topic)) continue;
        const prev = state.sent.get(frame.event);
        if (prev && prev.sig === sig && at - prev.at < options.quietResendMs) { suppressed++; continue; }
        let written = false;
        try { written = sub.write(text); } catch { written = false; }
        if (written) state.sent.set(frame.event, { sig, at });
      }
    };
    try {
      await options.poll(unionTopics(), emit);
    } catch {
      failed = true;
    }
    try {
      // Back off while nothing moves or the reads keep failing; any change
      // returns to the base cadence so live activity stays live.
      intervalMs = changed && !failed ? baseMs : Math.min(maxIntervalMs, intervalMs * 2);
      nextPollAt = now() + intervalMs;
    } finally {
      inFlight = false;
    }
    if (pending && subscribers.size > 0) {
      pending = false;
      void runPoll();
    }
  }

  function start(): void {
    if (timer) return;
    timer = setInterval(tick, baseMs);
    timer.unref?.();
  }

  function stop(): void {
    if (timer) clearInterval(timer);
    timer = null;
    intervalMs = baseMs;
    nextPollAt = 0;
    lastSig.clear();
  }

  return {
    subscribe(subscriber) {
      if (!subscribers.has(subscriber)) subscribers.set(subscriber, { sent: new Map() });
      start();
      // A new subscriber has nothing yet: poll now (coalesced with a poll in
      // flight) and return to the base cadence.
      intervalMs = baseMs;
      void runPoll();
      let released = false;
      return () => {
        if (released) return;
        released = true;
        subscribers.delete(subscriber);
        if (subscribers.size === 0) {
          stop();
          try { options.onIdle?.(); } catch { /* best effort */ }
        }
      };
    },
    requestPoll(opts = {}) {
      if (opts.reset) intervalMs = baseMs;
      nextPollAt = 0;
      if (opts.immediate) void runPoll();
    },
    stats: () => ({ polls, intervalMs, subscribers: subscribers.size, suppressed }),
    close() {
      subscribers.clear();
      stop();
    },
  };
}
