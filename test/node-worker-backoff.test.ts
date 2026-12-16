import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  WORKER_BACKOFF_BASE_MS, WORKER_BACKOFF_CAP_MS, nextWorkerBackoff, pendingWorkerBackoffMs, recordWorkerCycle,
  waitWorkerBackoff, workerCycleProductive,
} from '../src/core/drive/nodes/worker-backoff.js';

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'node-worker-backoff-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

describe('node worker idle backoff', () => {
  it('doubles from the base to a five-minute cap and resets on a productive cycle', () => {
    const delays: number[] = [];
    let idle = 0;
    for (let i = 0; i < 8; i++) {
      const step = nextWorkerBackoff(idle, false);
      idle = step.idleCycles;
      delays.push(step.delayMs);
    }
    expect(delays).toEqual([15_000, 30_000, 60_000, 120_000, 240_000, 300_000, 300_000, 300_000]);
    expect(WORKER_BACKOFF_BASE_MS).toBe(15_000);
    expect(WORKER_BACKOFF_CAP_MS).toBe(300_000);
    expect(nextWorkerBackoff(idle, true)).toEqual({ idleCycles: 0, delayMs: 0 });
    expect(nextWorkerBackoff(10_000, false).delayMs).toBe(WORKER_BACKOFF_CAP_MS);
  });

  it('counts a cycle as productive only when a slot claimed a job', () => {
    expect(workerCycleProductive({ jobId: 'j', completed: false, held: 'runner-error' })).toBe(true);
    expect(workerCycleProductive({ slots: 2, attempts: [{ pulled: false }, { jobId: 'j', completed: true }] })).toBe(true);
    expect(workerCycleProductive({ slots: 64, attempts: [{ held: 'attempt-unavailable', count: 64 }], skipped: 63 })).toBe(false);
    expect(workerCycleProductive({ held: 'host-paused' })).toBe(false);
    expect(workerCycleProductive({ pulled: false })).toBe(false);
  });

  it('persists the streak across worker processes and owes the next cycle its wait', () => {
    const now = Date.parse('2026-12-16T10:00:00.000Z');
    expect(pendingWorkerBackoffMs(dir, now)).toBe(0);
    expect(recordWorkerCycle(dir, false, now)).toEqual({ idleCycles: 1, delayMs: 15_000 });
    expect(recordWorkerCycle(dir, false, now)).toEqual({ idleCycles: 2, delayMs: 30_000 });
    expect(pendingWorkerBackoffMs(dir, now)).toBe(30_000);
    expect(pendingWorkerBackoffMs(dir, now + 20_000)).toBe(10_000);
    expect(pendingWorkerBackoffMs(dir, now + 60_000)).toBe(0);
    expect(JSON.parse(readFileSync(join(dir, 'worker-backoff.json'), 'utf8'))).toEqual({
      idleCycles: 2, notBefore: '2026-12-16T10:00:30.000Z' });
    expect(recordWorkerCycle(dir, true, now)).toEqual({ idleCycles: 0, delayMs: 0 });
    expect(pendingWorkerBackoffMs(dir, now)).toBe(0);
  });

  it('reads malformed or far-future state as bounded', () => {
    writeFileSync(join(dir, 'worker-backoff.json'), 'not json');
    expect(pendingWorkerBackoffMs(dir)).toBe(0);
    expect(recordWorkerCycle(dir, false).idleCycles).toBe(1);
    writeFileSync(join(dir, 'worker-backoff.json'), JSON.stringify({ idleCycles: 3, notBefore: '2099-01-01T00:00:00.000Z' }));
    expect(pendingWorkerBackoffMs(dir)).toBe(WORKER_BACKOFF_CAP_MS);
  });

  it('sleeps only when a wait is owed, never past the cap', async () => {
    const sleep = vi.fn(async () => undefined);
    await waitWorkerBackoff(0, sleep);
    expect(sleep).not.toHaveBeenCalled();
    await waitWorkerBackoff(10 * WORKER_BACKOFF_CAP_MS, sleep);
    expect(sleep).toHaveBeenCalledWith(WORKER_BACKOFF_CAP_MS);
  });
});
