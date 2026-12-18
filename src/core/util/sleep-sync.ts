/**
 * Blocking sleep for lock-retry loops that must not yield the thread —
 * `Atomics.wait` parks this thread without an event-loop turn, which is the
 * whole point when the waiter is the loop itself. Async waits belong to
 * `await-support.ts`.
 */
export function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}
