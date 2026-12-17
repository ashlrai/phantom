import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { readStableRegularFile } from '../../util/stable-file-read.js';
import { writePrivateFileAtomically } from '../../util/private-file-write.js';

/** `phm node worker` runs one bounded batch and exits; hosts restart it from a
 * shell loop (`while true; do phm node worker ...; sleep 15; done`). When the
 * pool is unreachable, refuses the join or has nothing to pull, that loop
 * would boot a fresh Node process (plus its SSH round trips) every ~15 s
 * forever. Each cycle therefore records how many unproductive cycles ran in a
 * row, and the next cycle waits before it joins: 15 s, 30 s, 60 s ... capped
 * at 5 minutes. One cycle that claims a job resets the streak. The state lives
 * on disk because each cycle is a separate process; a fresh host (no state)
 * never waits. */
export const WORKER_BACKOFF_BASE_MS = 15_000;
export const WORKER_BACKOFF_CAP_MS = 5 * 60_000;
const STATE_FILE = 'worker-backoff.json';

/** A cycle is productive when any slot claimed a job (completed, failed or
 * fenced alike): the queue had work, so the next cycle should start promptly. */
export function workerCycleProductive(result: Record<string, unknown>): boolean {
  const claimed = (entry: unknown): boolean =>
    typeof entry === 'object' && entry !== null && typeof (entry as { jobId?: unknown }).jobId === 'string';
  if (claimed(result)) return true;
  const attempts = result['attempts'];
  return Array.isArray(attempts) && attempts.some(claimed);
}

export interface WorkerBackoffStep { idleCycles: number; delayMs: number }

/** Next streak and wait: zero after a productive cycle, else doubling from the base to the cap. */
export function nextWorkerBackoff(previousIdleCycles: number, productive: boolean): WorkerBackoffStep {
  if (productive) return { idleCycles: 0, delayMs: 0 };
  const idleCycles = Math.min(Math.max(0, Math.floor(previousIdleCycles)) + 1, 64);
  const delayMs = Math.min(WORKER_BACKOFF_CAP_MS, WORKER_BACKOFF_BASE_MS * 2 ** Math.min(idleCycles - 1, 20));
  return { idleCycles, delayMs };
}

interface BackoffState { idleCycles: number; notBefore: number }

function readState(directory: string): BackoffState {
  const empty = { idleCycles: 0, notBefore: 0 };
  const path = join(directory, STATE_FILE);
  if (!existsSync(path)) return empty;
  try {
    const read = readStableRegularFile(path, { anchorPath: directory, maxFileBytes: 1024, remainingBytes: 1024 });
    if (!read.ok) return empty;
    const value = JSON.parse(read.text) as { idleCycles?: unknown; notBefore?: unknown };
    const idleCycles = Number.isSafeInteger(value.idleCycles) && (value.idleCycles as number) >= 0 ? value.idleCycles as number : 0;
    const notBefore = typeof value.notBefore === 'string' ? Date.parse(value.notBefore) : NaN;
    return { idleCycles, notBefore: Number.isFinite(notBefore) ? notBefore : 0 };
  } catch { return empty; }
}

/** Records the cycle's outcome and returns the wait the next cycle owes.
 * Persistence is best effort: a failed write only loses the streak's growth. */
export function recordWorkerCycle(directory: string, productive: boolean, now = Date.now()): WorkerBackoffStep {
  const step = nextWorkerBackoff(readState(directory).idleCycles, productive);
  try {
    writePrivateFileAtomically(join(directory, `${STATE_FILE}.${randomUUID()}.tmp`), join(directory, STATE_FILE),
      JSON.stringify({ idleCycles: step.idleCycles, notBefore: new Date(now + step.delayMs).toISOString() }) + '\n',
      { anchorPath: directory, label: 'Node worker backoff' });
  } catch { /* unwritable state: the next cycle starts without a wait */ }
  return step;
}

/** Milliseconds the next cycle still owes, never more than the cap (a clock
 * jump or a hand-edited file cannot park the worker for longer). */
export function pendingWorkerBackoffMs(directory: string, now = Date.now()): number {
  return Math.max(0, Math.min(WORKER_BACKOFF_CAP_MS, readState(directory).notBefore - now));
}

/** Waits out the backoff before the cycle joins anything. The worker holds no
 * session, lease or child yet, so SIGTERM/SIGINT keep their default meaning. */
export function waitWorkerBackoff(delayMs: number, sleep: (ms: number) => Promise<void> =
  ms => new Promise(resolve => setTimeout(resolve, ms))): Promise<void> {
  return delayMs > 0 ? sleep(Math.min(delayMs, WORKER_BACKOFF_CAP_MS)) : Promise.resolve();
}
