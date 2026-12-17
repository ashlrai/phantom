// A physical CPU measurement must not compete with another test worker.
// Keep the complete file and its original five-second per-case bound.
export const SERIAL_CPU_TEST_FILES = Object.freeze([
  'test/memory-evaluation-performance.test.ts',
  // Measures the probe's longest synchronous event-loop slice against a 20 ms
  // budget; a second unit fork pushed it to 31 ms on a hosted Mac (#760).
  'test/runtime-probe-event-loop.test.ts',
]);
