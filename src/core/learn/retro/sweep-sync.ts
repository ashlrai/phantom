/**
 * sweep-sync.ts — the daemon-side scheduler for the retro sweep and the
 * nightly retro, run on the self-improvement off-tick cadence.
 *
 * THE GAP THIS CLOSES: the sweep's only schedulers were the Verse console's
 * hourly timer (learn/retro/sweep-timer.ts, started by `ashlr verse` for the
 * live console) and the Lessons endpoints — every one inside the console
 * process. The daemon is where the sweep's OUTPUT is consumed:
 * producerGoalWithGuidance injects approved knowledge into every dispatched
 * prompt (daemon/loop.ts withApprovedKnowledge), and the knowledge
 * serve/outcome backlog feeds watch the same store. On an install that runs
 * the daemon without the console — a headless fleet, a community seat —
 * nothing ever ran a sweep: retro-sweeps.jsonl stayed empty (the
 * retro-sweep backlog feed deliberately stays quiet on a missing journal),
 * no new retros or knowledge candidates were produced, and the injection
 * channel served a frozen corpus while every downstream consumer looked
 * healthy. This module runs the same sweep on the daemon's cadence so the
 * producer lives wherever the consumer does.
 *
 * THE RULES, sharing the timer's semantics:
 *   - FRESHNESS IS THE COORDINATION POINT. retro-sweep.json's sweptAt is the
 *     last COMPLETED sweep from ANY caller — this job, the Verse timer, a
 *     manual POST, the stale-GET kick. A stamp younger than
 *     RETRO_SWEEP_SYNC_FRESH_MS (the timer's hourly interval) skips the
 *     sweep, so the two schedulers interleave through the shared state file
 *     instead of doubling up: on a console install Verse keeps its hourly
 *     cadence and this job almost always finds fresh state; on a headless
 *     install this job IS the cadence. A missing or unparsable stamp reads
 *     as never-swept — the same unknown-means-stale reading the timer's
 *     lastSweptAt dep applies — and the pass sweeps.
 *   - NIGHTLY RUNS EVERY PASS. runNightlyRetro self-gates — foundry
 *     .selfImprove, once per UTC day after 02:00, 'busy' on lock contention
 *     — so the pass attempts it unconditionally like the timer's tick does;
 *     the cheap not-due return is the common case, and a due night is never
 *     held back by a fresh hourly sweep.
 *   - SINGLE-FLIGHT. launchOffTickJob already refuses a second concurrent
 *     run of this job name; isRetroSweepInFlight() covers a sweep this
 *     process runs for another caller, and sweepRetros itself shares one
 *     in-flight promise, so even a race degrades to one sweep.
 *   - SAME KILL SWITCH, SAME TEST DEFAULT. retroSweepTimerEnabled gates the
 *     whole pass: ASHLR_RETRO_SWEEP_TIMER=0 disables background sweeping
 *     wherever it is scheduled, and the test-runner default keeps daemon
 *     tests hermetic.
 *   - BEST-EFFORT, NEVER THROWS. Store problems inside the sweep come back
 *     as RetroSweepResult.unavailable; a thrown pass reports state 'error'.
 *     The off-tick deadline bounds the wait; a slow sweep (daily-capped
 *     model calls) may finish detached — bounded work, and the fresh
 *     sweptAt it writes suppresses the next pass.
 */
import { runNightlyRetro, type NightlyRetroResult } from './nightly.js';
import {
  isRetroSweepInFlight,
  loadDefaultRetroSweepDeps,
  sweepRetros,
  type RetroSweepDeps,
  type RetroSweepResult,
} from './sweep.js';
import { readSweepState } from './store.js';
import { RETRO_SWEEP_INTERVAL_MS, retroSweepTimerEnabled } from './sweep-timer.js';

/**
 * Freshness window: a completed sweep younger than the timer's hourly
 * interval suppresses another. Named for this caller; the value IS the
 * shared cadence both schedulers honor.
 */
export const RETRO_SWEEP_SYNC_FRESH_MS = RETRO_SWEEP_INTERVAL_MS;

export type RetroSweepSyncState = 'swept' | 'fresh' | 'busy' | 'disabled' | 'stopped' | 'error';

export interface RetroSweepSyncResult {
  state: RetroSweepSyncState;
  /** sweptAt the freshness gate read; null when no completed sweep is journaled or the gate never ran. */
  lastSweptAt: string | null;
  /** The nightly retro outcome this pass; null when the env gate refused the pass entirely. */
  nightly: NightlyRetroResult | null;
  /** The sweep outcome when state === 'swept'; null otherwise. */
  sweep: RetroSweepResult | null;
  /** Bounded failure text when state is 'error'; absent otherwise. */
  error?: string;
}

export interface RetroSweepSyncOptions {
  /** Daemon/live config: loadDefaultRetroSweepDeps and runNightlyRetro read foundry.selfImprove and model/Jev config from it. */
  cfg?: unknown;
  now?: () => number;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  /** Freshness window override (tests); defaults to RETRO_SWEEP_SYNC_FRESH_MS. */
  freshMs?: number;
  // Test seams; production uses the real implementations above.
  nightly?: (cfg: unknown) => Promise<NightlyRetroResult>;
  readSweptAt?: () => Promise<string | null>;
  inFlight?: () => boolean;
  loadDeps?: (cfg: unknown) => Promise<RetroSweepDeps>;
  sweep?: (deps: RetroSweepDeps) => Promise<RetroSweepResult>;
}

const EMPTY_RESULT = { lastSweptAt: null, nightly: null, sweep: null } as const;

/**
 * One daemon-side maintenance pass: attempt the nightly retro (self-gated),
 * then sweep only when the last completed sweep — from any caller — is
 * older than the shared hourly interval. Safe to call any time; never
 * throws.
 */
export async function runRetroSweepSync(opts: RetroSweepSyncOptions = {}): Promise<RetroSweepSyncResult> {
  if (!retroSweepTimerEnabled(opts.env ?? process.env)) {
    return { ...EMPTY_RESULT, state: 'disabled' };
  }
  const now = opts.now ?? Date.now;
  let nightly: NightlyRetroResult | null = null;
  let lastSweptAt: string | null = null;
  try {
    nightly = await (opts.nightly ?? runNightlyRetro)(opts.cfg).catch(
      (): NightlyRetroResult => ({ status: 'unavailable', jobs: 0, reviews: 0, proposals: 0 }),
    );
    if (opts.signal?.aborted) return { state: 'stopped', lastSweptAt, nightly, sweep: null };
    const readSweptAt = opts.readSweptAt ?? (async () => (await readSweepState()).sweptAt);
    lastSweptAt = await readSweptAt();
    const lastMs = lastSweptAt === null ? Number.NaN : Date.parse(lastSweptAt);
    const freshMs = opts.freshMs ?? RETRO_SWEEP_SYNC_FRESH_MS;
    if (Number.isFinite(lastMs) && now() - lastMs < freshMs) {
      return { state: 'fresh', lastSweptAt, nightly, sweep: null };
    }
    if ((opts.inFlight ?? isRetroSweepInFlight)()) {
      return { state: 'busy', lastSweptAt, nightly, sweep: null };
    }
    const deps = await (opts.loadDeps ?? loadDefaultRetroSweepDeps)(opts.cfg);
    const sweep = await (opts.sweep ?? sweepRetros)(deps);
    return { state: 'swept', lastSweptAt, nightly, sweep };
  } catch (err) {
    // The pass never reported — keep the bounded failure text the way
    // syncWeightReplay does so the pass journal and the tick detail can
    // say what died instead of recording a bare 'error'.
    return {
      state: 'error',
      lastSweptAt,
      nightly,
      sweep: null,
      error: (err instanceof Error ? err.message : String(err)).slice(0, 200),
    };
  }
}
