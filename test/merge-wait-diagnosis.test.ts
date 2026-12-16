/**
 * fleet/merge-wait-diagnosis.ts — `diagnoseMergeWait` is the read-only
 * per-PR verdict `phm fleet merge-latency` reports: which pipeline stage the
 * PR is in, how long the current stage has been waiting, whether that wait
 * is past the stall limit, and what happens next on its own (merge queue,
 * required checks, recut loop, merge-retry or a person). Advice only — the
 * diagnosis never merges, requeues or skips a required check.
 *
 * The pinned contract: `state` maps the observed queue stage; a PR seen
 * opened but never queued or merged is `not_queued` (its wait runs from
 * open, not the stage clock); `elapsed_s`/`stage_waiting_s`/`stalled` stay
 * null whenever the recorded times cannot measure them; a dropped
 * auto-merge flips the next action to `merge_retry` on non-terminal PRs
 * only; terminal PRs are never stalled.
 */
import { describe, expect, it } from 'vitest';
import { diagnoseMergeWait, type MergeWaitInput } from '../src/core/fleet/merge-wait-diagnosis.js';
import type { MergeQueueStatus } from '../src/core/fleet/merge-queue-status.js';

const NOW = Date.UTC(2026, 11, 16, 12, 0, 0);
const MIN = 60_000;

const status = (stage: MergeQueueStatus['stage'], waiting_s: number | null = null): MergeQueueStatus =>
  ({ stage, since: null, waiting_s, delays_s: { queue: null, required_checks: null, conflict: null } });

const diagnose = (over: Partial<MergeWaitInput> = {}) => diagnoseMergeWait({
  times: {}, closed: false, status: status('unknown'), retryable: false, now: NOW, stalledAfter: 1800, ...over,
});

describe('merge-wait diagnosis: state mapping', () => {
  it('an opened-never-queued PR is not_queued and the loop enqueues it', () => {
    const d = diagnose({ times: { opened: NOW - 10 * MIN }, status: status('unknown') });
    expect(d).toMatchObject({
      state: 'not_queued',
      stage_waiting_s: 600,
      stalled: false,
      elapsed_s: 600,
      next: { action: 'enqueue', automatic: true },
    });
    expect(d.diagnosis).toBe('PR is not yet queued for 10m.');
  });

  it('no observations at all is unknown with an unmeasurable wait', () => {
    const d = diagnose({ status: status('unknown') });
    expect(d).toMatchObject({ state: 'unknown', stage_waiting_s: null, stalled: null, elapsed_s: null,
      next: { action: 'person', automatic: false } });
    expect(d.diagnosis).toBe('PR is in an unknown state; the wait cannot be measured from the recorded times.');
  });

  it('opened in the future cannot measure the not_queued wait', () => {
    const d = diagnose({ times: { opened: NOW + MIN }, status: status('unknown') });
    expect(d).toMatchObject({ state: 'not_queued', stage_waiting_s: null, stalled: null, elapsed_s: null });
    expect(d.diagnosis).toBe('PR is not yet queued; the wait cannot be measured from the recorded times.');
  });

  it('queue, required_checks, conflict, review and other map to their states and actions', () => {
    expect(diagnose({ status: status('queue', 60) })).toMatchObject({ state: 'queued', next: { action: 'merge_queue', automatic: true } });
    expect(diagnose({ status: status('required_checks', 60) })).toMatchObject({ state: 'required_checks', next: { action: 'required_checks', automatic: true } });
    expect(diagnose({ status: status('conflict', 60) })).toMatchObject({ state: 'conflict', next: { action: 'recut', automatic: true } });
    expect(diagnose({ status: status('review', 60) })).toMatchObject({ state: 'review', next: { action: 'person', automatic: false } });
    expect(diagnose({ status: status('other', 60) })).toMatchObject({ state: 'blocked', next: { action: 'person', automatic: false } });
  });
});

describe('merge-wait diagnosis: waiting, stalled and elapsed', () => {
  it('the current stage age comes from the observed status, rounded', () => {
    const d = diagnose({ status: status('queue', 300.4) });
    expect(d.stage_waiting_s).toBe(300);
    expect(d.diagnosis).toBe('PR is in the merge queue for 5m.');
  });

  it('a wait at the stall limit is stalled; just under it is not', () => {
    expect(diagnose({ status: status('queue', 1800) }).stalled).toBe(true);
    expect(diagnose({ status: status('queue', 1799) }).stalled).toBe(false);
  });

  it('a stalled wait names the limit and stage-specific advice', () => {
    const d = diagnose({ status: status('required_checks', 3600) });
    expect(d).toMatchObject({ state: 'required_checks', stalled: true, stage_waiting_s: 3600 });
    expect(d.diagnosis).toBe('PR is waiting on required checks for 1h 0m, past the 30m stall limit. ' +
      'Inspect pending or failed required checks; keep them enabled.');
    expect(diagnose({ status: status('conflict', 7200) }).diagnosis)
      .toBe('PR is blocked by a conflict for 2h 0m, past the 30m stall limit. Check that a recut was requested.');
    expect(diagnose({ status: status('review', 5400) }).diagnosis)
      .toBe('PR is waiting on review for 1h 30m, past the 30m stall limit. Obtain the required review.');
  });

  it('a null stage age reports unmeasurable, never a guessed zero', () => {
    const d = diagnose({ status: status('queue', null) });
    expect(d).toMatchObject({ stage_waiting_s: null, stalled: null });
    expect(d.diagnosis).toBe('PR is in the merge queue; the wait cannot be measured from the recorded times.');
  });

  it('elapsed runs opened-to-now while open and stays null on reversed bounds', () => {
    const open = diagnose({ times: { opened: NOW - 2 * 3600_000 }, status: status('queue', 60) });
    expect(open.elapsed_s).toBe(7200);
    const reversed = diagnose({ times: { opened: NOW, queued: NOW - MIN }, status: status('queue', 60) });
    expect(reversed.elapsed_s).toBeNull();
  });

  it('stage_times are the recorded boundaries as ISO, null when absent', () => {
    const d = diagnose({ times: { opened: NOW - MIN, queued: NOW - 30_000 }, status: status('queue', 30) });
    expect(d.stage_times).toEqual({
      opened_at: new Date(NOW - MIN).toISOString(),
      queued_at: new Date(NOW - 30_000).toISOString(),
      checks_passed_at: null,
      merged_at: null,
    });
  });
});

describe('merge-wait diagnosis: terminal states', () => {
  it('merged reports the full opened-to-merge elapsed and no stall', () => {
    const d = diagnose({ times: { opened: NOW - 7500_000, merged: NOW - MIN }, status: status('merged') });
    expect(d).toMatchObject({ state: 'merged', elapsed_s: 7500 - 60, stage_waiting_s: null, stalled: false,
      next: { action: 'none', automatic: false } });
    expect(d.diagnosis).toBe('Merged after 2h 4m.');
  });

  it('a merged PR with an unmeasurable boundary just says merged', () => {
    const d = diagnose({ times: { opened: NOW, merged: NOW - MIN }, status: status('merged') });
    expect(d).toMatchObject({ state: 'merged', elapsed_s: null });
    expect(d.diagnosis).toBe('Merged.');
    expect(diagnose({ times: { merged: NOW - MIN }, status: status('merged') }).diagnosis).toBe('Merged.');
  });

  it('a closed PR is closed whatever the stage — unless it merged', () => {
    expect(diagnose({ closed: true, status: status('queue', 500) }))
      .toMatchObject({ state: 'closed', stage_waiting_s: null, stalled: false, next: { action: 'none' } });
    expect(diagnose({ closed: true, status: status('queue', 500) }).diagnosis).toBe('Closed.');
    expect(diagnose({ closed: true, status: status('merged'), times: { merged: NOW - MIN } }).state).toBe('merged');
  });

  it('terminal PRs are never stalled and never retry', () => {
    const d = diagnose({ closed: true, status: status('closed'), retryable: true });
    expect(d).toMatchObject({ state: 'closed', stalled: false, next: { action: 'none', automatic: false } });
  });
});

describe('merge-wait diagnosis: merge-retry', () => {
  it('a retryable drop flips the next action to merge_retry, state unchanged', () => {
    const d = diagnose({ status: status('conflict', 100), retryable: true });
    expect(d).toMatchObject({ state: 'conflict', next: { action: 'merge_retry', automatic: true } });
    expect(d.next.note).toContain('phm fleet merge-retry');
  });

  it('retry does not apply to terminal PRs', () => {
    expect(diagnose({ status: status('review', 10), retryable: true }).next.action).toBe('merge_retry');
    expect(diagnose({ closed: true, status: status('review'), retryable: true }).next.action).toBe('none');
  });
});
