import type { DaemonTickPhase } from '../types.js';
import { recordTickPhase, runTickPhase, skipTickPhase, TICK_PHASE_GRACE_MS, type TickPhaseSkipped } from './tick-phases.js';

type History = Pick<NonNullable<DaemonTickPhase['offTick']>, 'lastStatus' | 'lastDurationMs' | 'lastSettledAt' | 'lastError'>;

interface Job {
  name: string;
  run: number;
  since: string;
  running: boolean;
  controller: AbortController;
  done: Promise<void>;
  last: History;
}

const jobs = new Map<string, Job>();

export function launchOffTickJob(
  name: string,
  run: (signal: AbortSignal) => Promise<unknown>,
  opts: {
    deadlineMs: number;
    graceMs?: number;
    parentSignal?: AbortSignal;
    log?: (line: string) => void;
    nowMs?: () => number;
  },
): DaemonTickPhase {
  const previous = jobs.get(name);
  let job = previous;
  const state = previous?.running ? 'running' : 'started';
  if (!previous?.running) {
    const now = opts.nowMs ?? Date.now;
    const controller = new AbortController();
    job = {
      name, run: (previous?.run ?? 0) + 1, since: new Date(now()).toISOString(),
      running: true, controller, done: Promise.resolve(), last: { ...previous?.last },
    };
    jobs.set(name, job);
    const current = job;
    const abort = (): void => controller.abort();
    if (opts.parentSignal?.aborted) abort();
    else opts.parentSignal?.addEventListener('abort', abort, { once: true });
    let innerSettled: Promise<unknown> = Promise.resolve();
    const bounded = runTickPhase(name, (signal) => {
      const inner = Promise.resolve().then(() => run(signal));
      innerSettled = inner.then(() => undefined, () => undefined);
      return inner;
    }, { ...opts, parentSignal: controller.signal, detached: true });
    current.done = bounded.then(async (result) => {
      await innerSettled;
      current.last = {
        lastStatus: result.status, lastDurationMs: result.durationMs,
        lastSettledAt: new Date(now()).toISOString(),
        ...(result.error !== undefined ? { lastError: result.error } : {}),
      };
      if (result.status === 'skipped') {
        try {
          opts.log?.(`[off-tick] job ${name.slice(0, 120)} skipped: ${result.error ?? 'no detail'}`);
        } catch { /* logging must not break job settlement */ }
      }
    }).finally(() => {
      current.running = false;
      opts.parentSignal?.removeEventListener('abort', abort);
    });
  }
  const active = job!;
  const record: DaemonTickPhase = {
    name: name.slice(0, 120), status: 'off-tick', durationMs: 0,
    error: `off-tick: ${state === 'running' ? 'still running since' : 'started run ' + active.run + ' since'} ${active.since}${state === 'running' ? ` (run ${active.run})` : ''}`,
    offTick: { state, run: active.run, since: active.since, ...active.last },
  };
  recordTickPhase(record);
  return record;
}

/**
 * Settle a state-reporting off-tick sync's result onto the phase outcome.
 * The metrics/fleet ledger-fold producers never throw — they report
 * `state` — and launchOffTickJob used to discard it, so a pass that could
 * not read its ledger or write its journal still recorded 'ok': a dead
 * evidence pipeline looked healthy in the off-tick history and the
 * tick-health backlog feed never saw it.
 *
 * The mapping follows the pr-rating/model-race precedent:
 *  - 'read'/'ok'          → null: the caller returns normally and the run
 *                           settles 'ok';
 *  - 'missing'/'skipped'  → skipTickPhase(detail ?? '<sync>: <state>'): a
 *                           designed absence (no ledger yet, an aborted
 *                           pass) is context, never a failure;
 *  - anything else        → throw, so runTickPhase records the run
 *                           'degraded' with the detail as lastError:
 *                           'unreadable', 'not-file', 'not-dir',
 *                           'too-large', 'telemetry-unreadable', 'error'
 *                           and every future degraded state mean the pass
 *                           could not do its work, and recurring degraded
 *                           runs become tick-health backlog items.
 */
export function settleOffTickSyncState(
  sync: string,
  state: string,
  detail?: string,
): TickPhaseSkipped | null {
  if (state === 'read' || state === 'ok') return null;
  if (state === 'missing' || state === 'skipped') {
    return skipTickPhase(detail ?? `${sync}: ${state}`);
  }
  throw new Error(detail ?? `${sync}: ${state}`);
}

export function offTickJobsSnapshot(): Array<{ name: string; running: boolean; run: number; since: string } & History> {
  return [...jobs.values()].map(({ name, running, run, since, last }) => ({ name, running, run, since, ...last }));
}

export async function cancelOffTickJobs(graceMs = TICK_PHASE_GRACE_MS): Promise<void> {
  const running = [...jobs.values()].filter((job) => job.running);
  for (const job of running) job.controller.abort();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.all(running.map((job) => job.done)),
      new Promise<void>((resolve) => { timer = setTimeout(resolve, Math.max(0, graceMs)); }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function resetOffTickJobsForTests(): void {
  for (const job of jobs.values()) job.controller.abort();
  jobs.clear();
}
