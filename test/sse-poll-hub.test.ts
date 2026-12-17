/**
 * sse-poll-hub.ts: one shared poll behind every /api/events stream.
 *
 * Proves, with fake timers: N subscribers cost one upstream poll per due
 * tick; the cadence doubles while nothing changes (or the poll fails) and
 * snaps back on a change, a new subscriber, or a reset; no subscriber means no
 * polling; unchanged frames are not re-sent until the quiet resend window.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSsePollHub, ssePollFrameSignature, type SsePollFrame, type SsePollSubscriber } from '../src/core/web/sse-poll-hub.js';

type Topic = 'a' | 'b';

const BASE = 1_500;
const MAX = 12_000;
const RESEND = 15_000;

function makeHub(opts: { fail?: () => boolean; value?: () => string } = {}) {
  const calls: Array<ReadonlySet<Topic>> = [];
  let value = opts.value ?? (() => 'same');
  const hub = createSsePollHub<Topic>({
    baseMs: BASE,
    maxIntervalMs: MAX,
    quietResendMs: RESEND,
    poll: async (topics, emit) => {
      calls.push(topics);
      if (opts.fail?.()) throw new Error('upstream unreachable');
      if (topics.has('a')) emit({ topic: 'a', event: 'ev-a', payload: { v: value(), observedAt: new Date().toISOString() } });
      if (topics.has('b')) emit({ topic: 'b', event: 'ev-b', payload: { v: 'b' } });
    },
    serialize: (frame: SsePollFrame<Topic>) => `event: ${frame.event}\ndata: ${JSON.stringify(frame.payload)}\n\n`,
  });
  return { hub, calls, setValue: (next: () => string) => { value = next; } };
}

function makeSub(topics: Topic[]) {
  const frames: string[] = [];
  const sub: SsePollSubscriber<Topic> & { ticks: number } = {
    topics: new Set(topics),
    ticks: 0,
    write(frame) { frames.push(frame); return true; },
    tick() { sub.ticks++; },
  };
  return { sub, frames, events: () => frames.map((f) => f.split('\n')[0]!.slice(7)) };
}

/** Times (ms after start) at which the hub polled. */
async function pollTimes(calls: unknown[], totalMs: number): Promise<number[]> {
  const times: number[] = [];
  let seen = calls.length;
  for (let t = 0; t < totalMs; t += BASE) {
    await vi.advanceTimersByTimeAsync(BASE);
    if (calls.length > seen) { times.push(t + BASE); seen = calls.length; }
  }
  return times;
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe('createSsePollHub', () => {
  it('N subscribers share one upstream poll per tick and one serialised frame', async () => {
    let n = 0;
    const { hub, calls } = makeHub({ value: () => String(n++) }); // always changing: base cadence
    const subs = Array.from({ length: 5 }, () => makeSub(['a']));
    for (const { sub } of subs) hub.subscribe(sub);
    await vi.advanceTimersByTimeAsync(0);
    // The first subscribe polls; the four that joined mid-poll coalesce into one rerun.
    expect(calls).toHaveLength(2);
    const before = calls.length;
    await vi.advanceTimersByTimeAsync(BASE * 10);
    expect(calls.length - before).toBe(10); // one poll per tick, not 5
    for (const { frames } of subs) expect(frames.length).toBeGreaterThanOrEqual(10);
    expect(subs[0]!.frames.at(-1)).toBe(subs[4]!.frames.at(-1)); // the same serialised frame
    hub.close();
  });

  it('polls only the union of subscribed topics', async () => {
    const { hub, calls } = makeHub();
    const a = makeSub(['a']);
    const b = makeSub(['b']);
    hub.subscribe(a.sub);
    await vi.advanceTimersByTimeAsync(0);
    expect([...calls.at(-1)!]).toEqual(['a']);
    hub.subscribe(b.sub);
    await vi.advanceTimersByTimeAsync(0);
    expect([...calls.at(-1)!].sort()).toEqual(['a', 'b']);
    expect(a.events()).toEqual(['ev-a']);
    expect(b.events()).toEqual(['ev-b']);
    hub.close();
  });

  it('backs off 1.5 → 3 → 6 → 12 s while nothing changes, capped at the max', async () => {
    const { hub, calls } = makeHub();
    hub.subscribe(makeSub(['a']).sub);
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toHaveLength(1);
    // First poll established the baseline (a change), so the next is one base later.
    const times = await pollTimes(calls, 60_000);
    const gaps = times.map((t, i) => t - (i === 0 ? 0 : times[i - 1]!));
    expect(gaps.slice(0, 5)).toEqual([1_500, 3_000, 6_000, 12_000, 12_000]);
    expect(Math.max(...gaps)).toBe(MAX);
    expect(hub.stats().intervalMs).toBe(MAX);
    hub.close();
  });

  it('a change returns to the base cadence', async () => {
    let v = 'x';
    const { hub, calls } = makeHub({ value: () => v });
    hub.subscribe(makeSub(['a']).sub);
    await vi.advanceTimersByTimeAsync(40_000);
    expect(hub.stats().intervalMs).toBe(MAX);
    v = 'y';
    const changedAt = calls.length;
    while (calls.length === changedAt) await vi.advanceTimersByTimeAsync(BASE);
    expect(hub.stats().intervalMs).toBe(BASE);
    const before = calls.length;
    await vi.advanceTimersByTimeAsync(BASE);
    expect(calls.length).toBe(before + 1);
    hub.close();
  });

  it('backs off while the upstream poll fails, and recovers on success', async () => {
    let failing = true;
    let n = 0;
    const { hub, calls } = makeHub({ fail: () => failing, value: () => String(n++) });
    hub.subscribe(makeSub(['a']).sub);
    await vi.advanceTimersByTimeAsync(0);
    const times = await pollTimes(calls, 45_000);
    expect(times.length).toBeLessThanOrEqual(6); // 1.5 s fixed polling would be 30
    expect(hub.stats().intervalMs).toBe(MAX);
    failing = false;
    await vi.advanceTimersByTimeAsync(MAX);
    expect(hub.stats().intervalMs).toBe(BASE);
    hub.close();
  });

  it('requestPoll({ reset }) (a mutation) drops the backoff and polls on the next tick', async () => {
    const { hub, calls } = makeHub();
    hub.subscribe(makeSub(['a']).sub);
    await vi.advanceTimersByTimeAsync(40_000);
    expect(hub.stats().intervalMs).toBe(MAX);
    const before = calls.length;
    hub.requestPoll({ reset: true });
    await vi.advanceTimersByTimeAsync(BASE);
    expect(calls.length).toBe(before + 1);
    hub.close();
  });

  it('stops polling entirely when the last subscriber leaves, and restarts on the next', async () => {
    const onIdle = vi.fn();
    const calls: number[] = [];
    const hub = createSsePollHub<Topic>({
      baseMs: BASE, maxIntervalMs: MAX, quietResendMs: RESEND, onIdle,
      poll: async () => { calls.push(Date.now()); },
      serialize: () => '',
    });
    const one = makeSub(['a']);
    const two = makeSub(['a']);
    const leaveOne = hub.subscribe(one.sub);
    const leaveTwo = hub.subscribe(two.sub);
    await vi.advanceTimersByTimeAsync(10_000);
    leaveOne();
    expect(onIdle).not.toHaveBeenCalled();
    leaveTwo();
    expect(onIdle).toHaveBeenCalledTimes(1);
    const idleAt = calls.length;
    const ticksAt = one.sub.ticks + two.sub.ticks;
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(calls.length).toBe(idleAt);
    expect(one.sub.ticks + two.sub.ticks).toBe(ticksAt);
    expect(vi.getTimerCount()).toBe(0);
    hub.subscribe(makeSub(['a']).sub);
    await vi.advanceTimersByTimeAsync(0);
    expect(calls.length).toBe(idleAt + 1);
    hub.close();
  });

  it('runs the cheap per-subscriber tick every base interval, even while the poll is backed off', async () => {
    const { hub } = makeHub();
    const s = makeSub(['a']);
    hub.subscribe(s.sub);
    await vi.advanceTimersByTimeAsync(BASE * 20);
    expect(s.sub.ticks).toBe(20);
    hub.close();
  });

  it('does not re-send an unchanged frame (observedAt ignored) until the quiet resend window', async () => {
    const { hub } = makeHub();
    const s = makeSub(['a']);
    hub.subscribe(s.sub);
    await vi.advanceTimersByTimeAsync(0);
    expect(s.events()).toEqual(['ev-a']);
    await vi.advanceTimersByTimeAsync(RESEND - BASE);
    expect(s.events()).toEqual(['ev-a']);
    await vi.advanceTimersByTimeAsync(RESEND);
    expect(s.events()).toEqual(['ev-a', 'ev-a']);
    expect(hub.stats().suppressed).toBeGreaterThan(0);
    hub.close();
  });

  it('a late subscriber gets the current frames at once; a refused write is retried next poll', async () => {
    const { hub } = makeHub({ value: () => 'v1' });
    const first = makeSub(['a']);
    hub.subscribe(first.sub);
    await vi.advanceTimersByTimeAsync(5_000);
    const late = makeSub(['a']);
    hub.subscribe(late.sub);
    await vi.advanceTimersByTimeAsync(0);
    expect(late.events()).toEqual(['ev-a']);

    let accept = false;
    const slow: SsePollSubscriber<Topic> & { got: number } = {
      topics: new Set<Topic>(['a']), got: 0,
      write() { if (!accept) return false; slow.got++; return true; },
    };
    hub.subscribe(slow);
    await vi.advanceTimersByTimeAsync(0);
    expect(slow.got).toBe(0);
    accept = true;
    await vi.advanceTimersByTimeAsync(MAX);
    expect(slow.got).toBe(1);
    hub.close();
  });

  it('signature ignores volatile observedAt stamps only', () => {
    const a = 'event: x\ndata: {"v":1,"observedAt":"2026-01-01T00:00:00.000Z"}\n\n';
    const b = 'event: x\ndata: {"v":1,"observedAt":"2026-01-01T00:00:09.000Z"}\n\n';
    const c = 'event: x\ndata: {"v":2,"observedAt":"2026-01-01T00:00:09.000Z"}\n\n';
    expect(ssePollFrameSignature(a)).toBe(ssePollFrameSignature(b));
    expect(ssePollFrameSignature(a)).not.toBe(ssePollFrameSignature(c));
  });
});
