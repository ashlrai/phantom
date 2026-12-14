/**
 * runRetroSweepSync (learn/retro/sweep-sync.ts): the daemon-side scheduler
 * for the retro sweep + nightly retro on the self-improvement off-tick
 * cadence. Every store, clock and sweep is injected — nothing touches HOME,
 * the ledger, the inbox or a model. The env gate is exercised through the
 * injected env bag, never process.env mutation.
 */
import { describe, expect, it, vi } from 'vitest';

import type { NightlyRetroResult } from '../src/core/learn/retro/nightly.js';
import {
  RETRO_SWEEP_SYNC_FRESH_MS,
  runRetroSweepSync,
  type RetroSweepSyncOptions,
} from '../src/core/learn/retro/sweep-sync.js';
import type { RetroSweepDeps, RetroSweepResult } from '../src/core/learn/retro/sweep.js';
import { RETRO_SWEEP_INTERVAL_MS } from '../src/core/learn/retro/sweep-timer.js';

const NOW = Date.parse('2026-11-24T12:00:00.000Z');
const HOUR = 60 * 60_000;

const NIGHTLY_OK: NightlyRetroResult = { status: 'not-due', jobs: 0, reviews: 0, proposals: 0 };
const SWEEP_OK: RetroSweepResult = { created: 2, candidates: 3, modelRefined: 0, unavailable: [], sweptAt: '2026-11-24T12:00:00.000Z' };
const DEPS = {} as RetroSweepDeps;

function harness(over: Partial<RetroSweepSyncOptions> = {}) {
  const nightly = vi.fn(async (): Promise<NightlyRetroResult> => NIGHTLY_OK);
  const readSweptAt = vi.fn(async (): Promise<string | null> => null);
  const inFlight = vi.fn(() => false);
  const loadDeps = vi.fn(async (): Promise<RetroSweepDeps> => DEPS);
  const sweep = vi.fn(async (): Promise<RetroSweepResult> => SWEEP_OK);
  const opts: RetroSweepSyncOptions = {
    cfg: { foundry: { selfImprove: true } },
    now: () => NOW,
    env: {},
    nightly,
    readSweptAt,
    inFlight,
    loadDeps,
    sweep,
    ...over,
  };
  return { opts, nightly, readSweptAt, inFlight, loadDeps, sweep };
}

describe('runRetroSweepSync env gate', () => {
  it('is disabled under a test runner or the kill switch, and nothing else runs', async () => {
    for (const env of [{ VITEST: 'true' }, { NODE_ENV: 'test' }, { ASHLR_RETRO_SWEEP_TIMER: '0' }]) {
      const h = harness({ env });
      const result = await runRetroSweepSync(h.opts);
      expect(result.state).toBe('disabled');
      expect(result.nightly).toBeNull();
      expect(result.sweep).toBeNull();
      expect(h.nightly).not.toHaveBeenCalled();
      expect(h.sweep).not.toHaveBeenCalled();
    }
    // This very process is a vitest worker: the default env read disables too.
    const h = harness({ env: undefined });
    const result = await runRetroSweepSync(h.opts);
    expect(result.state).toBe('disabled');
    expect(h.sweep).not.toHaveBeenCalled();
  });

  it('honors the explicit on flag even under a test runner', async () => {
    const h = harness({ env: { VITEST: 'true', ASHLR_RETRO_SWEEP_TIMER: '1' } });
    const result = await runRetroSweepSync(h.opts);
    expect(result.state).toBe('swept');
  });
});

describe('runRetroSweepSync freshness gate', () => {
  it('skips the sweep when the last completed sweep is inside the shared hourly interval, but still runs nightly', async () => {
    const recent = new Date(NOW - HOUR + 1).toISOString();
    const h = harness({ readSweptAt: vi.fn(async () => recent) });
    const result = await runRetroSweepSync(h.opts);
    expect(result.state).toBe('fresh');
    expect(result.lastSweptAt).toBe(recent);
    expect(result.nightly).toEqual(NIGHTLY_OK);
    expect(result.sweep).toBeNull();
    expect(h.nightly).toHaveBeenCalledTimes(1);
    expect(h.loadDeps).not.toHaveBeenCalled();
    expect(h.sweep).not.toHaveBeenCalled();
  });

  it('sweeps when the last completed sweep is older than the interval', async () => {
    const stale = new Date(NOW - RETRO_SWEEP_SYNC_FRESH_MS).toISOString();
    const h = harness({ readSweptAt: vi.fn(async () => stale) });
    const result = await runRetroSweepSync(h.opts);
    expect(result.state).toBe('swept');
    expect(result.sweep).toEqual(SWEEP_OK);
    expect(h.sweep).toHaveBeenCalledWith(DEPS);
    expect(h.loadDeps).toHaveBeenCalledWith(h.opts.cfg);
  });

  it('treats a missing or unparsable stamp as never-swept', async () => {
    for (const stamp of [null, 'not-a-date', '']) {
      const h = harness({ readSweptAt: vi.fn(async () => stamp) });
      const result = await runRetroSweepSync(h.opts);
      expect(result.state).toBe('swept');
      expect(result.lastSweptAt).toBe(stamp);
    }
  });

  it('treats a future-dated stamp as fresh — clock skew suppresses, never doubles', async () => {
    const future = new Date(NOW + HOUR).toISOString();
    const h = harness({ readSweptAt: vi.fn(async () => future) });
    const result = await runRetroSweepSync(h.opts);
    expect(result.state).toBe('fresh');
    expect(h.sweep).not.toHaveBeenCalled();
  });

  it('honors a freshMs override', async () => {
    const stamp = new Date(NOW - 5 * 60_000).toISOString();
    const h = harness({ readSweptAt: vi.fn(async () => stamp), freshMs: 10 * 60_000 });
    const result = await runRetroSweepSync(h.opts);
    expect(result.state).toBe('fresh');
    const h2 = harness({ readSweptAt: vi.fn(async () => stamp), freshMs: 60_000 });
    const result2 = await runRetroSweepSync(h2.opts);
    expect(result2.state).toBe('swept');
  });
});

describe('runRetroSweepSync single-flight and failure honesty', () => {
  it('skips as busy while another sweep is in flight in this process', async () => {
    const h = harness({ inFlight: vi.fn(() => true) });
    const result = await runRetroSweepSync(h.opts);
    expect(result.state).toBe('busy');
    expect(result.nightly).toEqual(NIGHTLY_OK);
    expect(h.sweep).not.toHaveBeenCalled();
  });

  it('reports error when the sweep throws, keeping the nightly outcome', async () => {
    const h = harness({ sweep: vi.fn(async () => { throw new Error('store exploded'); }) });
    const result = await runRetroSweepSync(h.opts);
    expect(result.state).toBe('error');
    expect(result.sweep).toBeNull();
    expect(result.nightly).toEqual(NIGHTLY_OK);
  });

  it('carries the bounded failure text on a reported error', async () => {
    const h = harness({ loadDeps: vi.fn(async () => { throw new Error('deps exploded: detail'); }) });
    const result = await runRetroSweepSync(h.opts);
    expect(result.state).toBe('error');
    expect(result.error).toContain('deps exploded');
    const h2 = harness({ readSweptAt: vi.fn(async () => { throw new Error(`state read ${'x'.repeat(500)}`); }) });
    const result2 = await runRetroSweepSync(h2.opts);
    expect(result2.state).toBe('error');
    expect(result2.error!.length).toBeLessThanOrEqual(200);
  });

  it('reports a throwing nightly as unavailable and still sweeps', async () => {
    const h = harness({
      nightly: vi.fn(async () => { throw new Error('nightly exploded'); }),
    });
    const result = await runRetroSweepSync(h.opts);
    expect(result.state).toBe('swept');
    expect(result.nightly).toEqual({ status: 'unavailable', jobs: 0, reviews: 0, proposals: 0 });
    expect(h.sweep).toHaveBeenCalledTimes(1);
  });

  it('stops before the sweep when the signal aborts during nightly', async () => {
    const controller = new AbortController();
    const h = harness({
      signal: controller.signal,
      nightly: vi.fn(async () => { controller.abort(); return NIGHTLY_OK; }),
    });
    const result = await runRetroSweepSync(h.opts);
    expect(result.state).toBe('stopped');
    expect(result.nightly).toEqual(NIGHTLY_OK);
    expect(h.sweep).not.toHaveBeenCalled();
  });

  it('never throws even when every seam fails', async () => {
    const h = harness({
      readSweptAt: vi.fn(async () => { throw new Error('state unreadable'); }),
      loadDeps: vi.fn(async () => { throw new Error('deps unavailable'); }),
    });
    const result = await runRetroSweepSync(h.opts);
    expect(result.state).toBe('error');
    expect(result.nightly).toEqual(NIGHTLY_OK);
  });
});

describe('RETRO_SWEEP_SYNC_FRESH_MS', () => {
  it('is the timer hourly interval — one shared cadence for both schedulers', () => {
    expect(RETRO_SWEEP_SYNC_FRESH_MS).toBe(RETRO_SWEEP_INTERVAL_MS);
    expect(RETRO_SWEEP_SYNC_FRESH_MS).toBe(HOUR);
  });
});
