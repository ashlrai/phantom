/**
 * vision/stream-guard.ts — run each streamed step line exactly once.
 *
 * A planner (Leader seat, fleet job plan) can write its plan one step per line
 * and Phantom can start the first step while later lines are still arriving.
 * Transports repeat themselves: a chunk is delivered twice, chunks arrive out
 * of order, a reconnect or a retried turn starts the reply over. Without a
 * guard the second copy of a line runs the step twice.
 *
 * StreamGuard turns {text, offset, attempt} deltas back into the reply's text,
 * in order and once:
 *
 *   - a chunk the guard already holds (same offset, same text) is dropped;
 *   - a chunk that arrives ahead of a gap waits until the gap is filled;
 *   - a chunk from an older attempt is ignored;
 *   - a newer attempt starts over at offset 0 and passes on only text beyond
 *     the lines that already ran, after checking that it starts with exactly
 *     those lines. A retry that disagrees with a step that already ran is a
 *     different plan: the guard reports diverged and stays halted, so the turn
 *     stops instead of running half of two plans.
 *
 * dispatchStreamedSteps drives a guard from a stream and runs each complete
 * line through the caller's executor, serially, while the stream keeps
 * flowing. It never retries a step and never runs one after a divergence,
 * an executor failure or an abort. Ported in spirit from Freefall's
 * brain/stream_guard.py (MIT, github.com/walidboulanouar/freefall).
 */

export interface StreamDelta {
  /** Text of this chunk. */
  readonly text: string;
  /** Character offset of this chunk within its attempt's reply. */
  readonly offset: number;
  /** Attempt number; a retry or reconnect that restarts the reply uses a higher one. */
  readonly attempt: number;
}

export type GuardHalt = 'diverged' | 'overflow' | 'invalid';

export interface GuardStep {
  /** Complete lines released by this push, each exactly once, in order. */
  readonly lines: string[];
  /** Set once the guard halts; every later push returns it with no lines. */
  readonly halted: GuardHalt | null;
}

/** Most text one reply may hold before the guard halts with overflow. */
export const STREAM_GUARD_MAX_CHARS = 1_000_000;
/** Most out-of-order chunks held while waiting for a gap. */
export const STREAM_GUARD_MAX_PENDING = 1024;

export class StreamGuard {
  private attempt = -1;
  private received = '';
  private pending = new Map<number, string>();
  /** Text through the last released line, newline included: what already ran. */
  private committed = '';
  private releasedCount = 0;
  private halt: GuardHalt | null = null;

  constructor(private readonly maxChars = STREAM_GUARD_MAX_CHARS, private readonly maxPending = STREAM_GUARD_MAX_PENDING) {}

  get halted(): GuardHalt | null { return this.halt; }
  /** Lines released so far. */
  get released(): number { return this.releasedCount; }

  push(delta: StreamDelta): GuardStep {
    if (this.halt) return { lines: [], halted: this.halt };
    if (typeof delta?.text !== 'string' || !Number.isSafeInteger(delta.offset) || delta.offset < 0
      || !Number.isSafeInteger(delta.attempt) || delta.attempt < 0) return this.stop('invalid');
    if (delta.attempt < this.attempt) return { lines: [], halted: null };
    if (delta.attempt > this.attempt) {
      this.attempt = delta.attempt;
      this.received = '';
      this.pending.clear();
    }
    if (delta.text === '') return { lines: [], halted: null };
    if (delta.offset > this.received.length) {
      const held = this.pending.get(delta.offset);
      if (held !== undefined && held !== delta.text && !held.startsWith(delta.text) && !delta.text.startsWith(held)) return this.stop('diverged');
      if (held === undefined || delta.text.length > held.length) this.pending.set(delta.offset, delta.text);
      if (this.pending.size > this.maxPending) return this.stop('overflow');
      return { lines: [], halted: null };
    }
    const merged = this.absorb(delta.offset, delta.text);
    if (merged) return merged;
    // Fill from held chunks that now touch the end.
    for (;;) {
      let progressed = false;
      for (const [offset, text] of this.pending) {
        if (offset > this.received.length) continue;
        this.pending.delete(offset);
        const stopped = this.absorb(offset, text);
        if (stopped) return stopped;
        progressed = true;
      }
      if (!progressed) break;
    }
    return this.release(false);
  }

  /** End of the current attempt: release a final line that has no newline. */
  finish(): GuardStep {
    if (this.halt) return { lines: [], halted: this.halt };
    return this.release(true);
  }

  private absorb(offset: number, text: string): GuardStep | null {
    const overlap = this.received.length - offset;
    if (overlap > 0) {
      const known = this.received.slice(offset, offset + Math.min(overlap, text.length));
      if (known !== text.slice(0, known.length)) return this.stop('diverged');
      if (text.length <= overlap) return null;
      text = text.slice(overlap);
    }
    this.received += text;
    if (this.received.length > this.maxChars) return this.stop('overflow');
    const n = Math.min(this.received.length, this.committed.length);
    if (this.received.slice(0, n) !== this.committed.slice(0, n)) return this.stop('diverged');
    return null;
  }

  private release(final: boolean): GuardStep {
    if (this.received.length <= this.committed.length) return { lines: [], halted: null };
    const fresh = this.received.slice(this.committed.length);
    const cut = final ? fresh.length : fresh.lastIndexOf('\n') + 1;
    if (cut <= 0) return { lines: [], halted: null };
    const chunk = fresh.slice(0, cut);
    this.committed += final && !chunk.endsWith('\n') ? chunk + '\n' : chunk;
    if (final && !this.received.endsWith('\n')) this.received += '\n';
    const lines = chunk.split('\n').map(line => line.replace(/\r$/, '')).filter(line => line.trim() !== '');
    this.releasedCount += lines.length;
    return { lines, halted: null };
  }

  private stop(reason: GuardHalt): GuardStep {
    this.halt = reason;
    this.pending.clear();
    return { lines: [], halted: reason };
  }
}

export type DispatchStatus = 'complete' | 'diverged' | 'overflow' | 'invalid' | 'failed' | 'aborted';

export interface DispatchResult {
  readonly status: DispatchStatus;
  /** Lines whose executor finished, in order. */
  readonly executed: string[];
  /** The line whose executor threw, when status is failed. */
  readonly failedLine?: string;
  readonly error?: string;
}

export interface DispatchOptions {
  readonly signal?: AbortSignal;
}

/**
 * Feed a stream of deltas (or plain sequential string chunks, read as one
 * attempt) through a StreamGuard and run each complete line once, serially,
 * starting as soon as the line is complete. The stream keeps being read while
 * a step runs. Any halt, executor error or abort stops further steps and
 * closes the stream.
 */
export async function dispatchStreamedSteps(
  stream: AsyncIterable<StreamDelta | string>,
  execute: (line: string, index: number) => void | Promise<void>,
  options: DispatchOptions = {},
): Promise<DispatchResult> {
  const guard = new StreamGuard();
  const queue: string[] = [];
  const executed: string[] = [];
  let ended = false;
  let stopped: { status: DispatchStatus; failedLine?: string; error?: string } | null = null;
  let wake: (() => void) | null = null;
  const notify = () => { const w = wake; wake = null; w?.(); };
  const aborted = () => options.signal?.aborted === true;
  const onAbort = () => { if (!stopped) stopped = { status: 'aborted' }; notify(); };
  options.signal?.addEventListener('abort', onAbort, { once: true });

  const worker = (async () => {
    for (;;) {
      if (stopped) return;
      if (aborted()) { stopped = { status: 'aborted' }; return; }
      const line = queue.shift();
      if (line === undefined) {
        if (ended) return;
        await new Promise<void>(resolve => { wake = resolve; });
        continue;
      }
      try {
        await execute(line, executed.length);
        executed.push(line);
      } catch (err) {
        stopped = { status: 'failed', failedLine: line, error: err instanceof Error ? err.message.slice(0, 240) : 'error' };
        return;
      }
    }
  })();

  const iterator = stream[Symbol.asyncIterator]();
  let plainOffset = 0;
  try {
    if (aborted()) stopped = { status: 'aborted' };
    while (!stopped) {
      const next = await iterator.next();
      if (next.done) break;
      if (stopped) break;
      const value = next.value;
      const delta: StreamDelta = typeof value === 'string' ? { text: value, offset: plainOffset, attempt: 0 } : value;
      if (typeof value === 'string') plainOffset += value.length;
      const step = guard.push(delta);
      if (step.halted) { stopped = { status: step.halted }; break; }
      if (step.lines.length) { queue.push(...step.lines); notify(); }
    }
    if (!stopped) {
      const tail = guard.finish();
      if (tail.lines.length) queue.push(...tail.lines);
    }
  } catch (err) {
    if (!stopped) stopped = { status: 'failed', error: err instanceof Error ? err.message.slice(0, 240) : 'stream error' };
  } finally {
    ended = true;
    notify();
    if (stopped) { try { await iterator.return?.(); } catch { /* closing only */ } }
  }
  await worker;
  options.signal?.removeEventListener('abort', onAbort);
  const final = stopped as { status: DispatchStatus; failedLine?: string; error?: string } | null;
  return final ? { ...final, executed } : { status: 'complete', executed };
}
