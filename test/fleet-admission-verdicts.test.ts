/**
 * The dispatcher admission reads every fleet report shares: the lane launch
 * target (lane-launch-target.ts, 20+ readers: status, unfed, lane-starve,
 * launchable, autopilot, planner, idle-slots …) and the fleet-wide stop
 * verdict plus its recorded reason (fleet-stop.ts, behind `phm fleet unfed`
 * and `phm fleet lane-starve`). These pin the public contract on
 * dispatchd status.json snapshots directly, so a report can never call a
 * stopped fleet "nothing starved" or invent a stop cause.
 */
import { describe, expect, it } from 'vitest';
import {
  dispatcherAdmissionHeadroom, laneLaunchTarget, validDispatcherAdmissionDecision,
} from '../src/core/fleet/lane-launch-target.js';
import { fleetStopVerdict, stopWhy } from '../src/core/fleet/fleet-stop.js';

const TICK = '2026-12-16T14:00:00Z';
const status = (admission: Record<string, unknown> | undefined, extra: Record<string, unknown> = {}) =>
  ({ last_tick: TICK, ...(admission === undefined ? {} : { admission }), ...extra });

describe('laneLaunchTarget', () => {
  it('tightens to the controller effective target but never exceeds the configured one', () => {
    expect(laneLaunchTarget(6, 2)).toBe(2);
    expect(laneLaunchTarget(6, 0)).toBe(0);
    expect(laneLaunchTarget(6, 9)).toBe(6);
  });

  it('keeps the configured target when no effective reading exists', () => {
    expect(laneLaunchTarget(4, null)).toBe(4);
    expect(laneLaunchTarget(4, undefined)).toBe(4);
  });
});

describe('validDispatcherAdmissionDecision', () => {
  it('accepts legacy records with neither field, and a lone decision', () => {
    expect(validDispatcherAdmissionDecision(undefined, undefined)).toBe(true);
    expect(validDispatcherAdmissionDecision(undefined, 'admit')).toBe(true);
    expect(validDispatcherAdmissionDecision(undefined, 'stop')).toBe(true);
  });

  it('requires a boolean admit whose decision, when present, agrees', () => {
    expect(validDispatcherAdmissionDecision(true, 'admit')).toBe(true);
    expect(validDispatcherAdmissionDecision(false, 'stop')).toBe(true);
    expect(validDispatcherAdmissionDecision(false, undefined)).toBe(true);
    expect(validDispatcherAdmissionDecision(true, 'stop')).toBe(false);
    expect(validDispatcherAdmissionDecision(false, 'admit')).toBe(false);
    expect(validDispatcherAdmissionDecision('true', 'admit')).toBe(false);
    expect(validDispatcherAdmissionDecision(undefined, 'maybe')).toBe(false);
  });
});

describe('dispatcherAdmissionHeadroom', () => {
  it('is cap minus running, floored at zero, for this tick', () => {
    expect(dispatcherAdmissionHeadroom({ ts: TICK, cap: 10, running: 7, admit: true }, TICK)).toBe(3);
    expect(dispatcherAdmissionHeadroom({ cap: 10, running: 12 }, TICK)).toBe(0);
  });

  it('is zero whenever the tick stopped admission, whatever the counts say', () => {
    expect(dispatcherAdmissionHeadroom({ cap: 10, running: 1, admit: false }, TICK)).toBe(0);
    expect(dispatcherAdmissionHeadroom({ cap: 10, running: 1, decision: 'stop' }, TICK)).toBe(0);
    expect(dispatcherAdmissionHeadroom({ cap: 10, running: 1, admit: true, gate_reason: 'disk hard stop' }, TICK)).toBe(0);
    expect(dispatcherAdmissionHeadroom({ admit: false }, TICK)).toBe(0);
  });

  it('is unknown (null) for a stale, foreign, incoherent or uncounted snapshot', () => {
    expect(dispatcherAdmissionHeadroom({ ts: 'older-tick', cap: 10, running: 1 }, TICK)).toBeNull();
    expect(dispatcherAdmissionHeadroom({ cap: 10, running: 1, admit: true, decision: 'stop' }, TICK)).toBeNull();
    expect(dispatcherAdmissionHeadroom({ cap: 10, running: -1 }, TICK)).toBeNull();
    expect(dispatcherAdmissionHeadroom({ cap: 1.5, running: 0 }, TICK)).toBeNull();
    expect(dispatcherAdmissionHeadroom({ admit: true }, TICK)).toBeNull();
    expect(dispatcherAdmissionHeadroom(null, TICK)).toBeNull();
    expect(dispatcherAdmissionHeadroom([], TICK)).toBeNull();
    // A whitespace-only gate reason is no stop.
    expect(dispatcherAdmissionHeadroom({ cap: 4, running: 1, gate_reason: '  ' }, TICK)).toBe(3);
  });
});

describe('fleetStopVerdict', () => {
  it('a recorded pause is admission_stopped even with no admission block', () => {
    expect(fleetStopVerdict({ paused: true })).toBe('admission_stopped');
    expect(fleetStopVerdict({ paused: '2026-12-16 13:00:00 disk low' })).toBe('admission_stopped');
  });

  it('a same-tick gate reason is admission_stopped', () => {
    expect(fleetStopVerdict(status({ ts: TICK, admit: false, decision: 'stop', gate_reason: 'load gate tripped' })))
      .toBe('admission_stopped');
  });

  it('a spent cap, spent launch budget or explicit stop is global_admission', () => {
    expect(fleetStopVerdict(status({ cap: 8, running: 8, admit: true }))).toBe('global_admission');
    expect(fleetStopVerdict(status({ cap: 8, running: 2, claim_limit: 2 }, { launched_this_tick: ['a', 'b'] })))
      .toBe('global_admission');
    expect(fleetStopVerdict(status({ admit: false }))).toBe('global_admission');
    expect(fleetStopVerdict(status({ decision: 'stop' }))).toBe('global_admission');
  });

  it('is null for an admitting tick, a missing block, a stale block or an incoherent verdict', () => {
    expect(fleetStopVerdict(status({ cap: 8, running: 3, claim_limit: 4, admit: true }, { launched_this_tick: ['a'] })))
      .toBeNull();
    expect(fleetStopVerdict(status(undefined))).toBeNull();
    expect(fleetStopVerdict(status({ ts: 'older-tick', admit: false, gate_reason: 'disk' }))).toBeNull();
    expect(fleetStopVerdict(status({ admit: true, decision: 'stop', gate_reason: 'disk' }))).toBeNull();
    expect(fleetStopVerdict(status({ cap: 'eight', running: 9 }))).toBeNull();
  });

  it('agrees with the headroom read: a stop verdict never leaves headroom', () => {
    const snapshots = [
      { cap: 8, running: 8, admit: true }, { admit: false }, { decision: 'stop' }, { gate_reason: 'disk', admit: false },
    ];
    for (const admission of snapshots) {
      expect(fleetStopVerdict(status(admission))).not.toBeNull();
      expect(dispatcherAdmissionHeadroom(admission, TICK)).toBe(0);
    }
  });
});

describe('stopWhy', () => {
  it('parses the pause marker like the PAUSE file: reasons and since', () => {
    expect(stopWhy({ paused: '2026-12-16T13:00:00Z disk low; manual hold' }))
      .toBe('pause file: disk low; manual hold, since 2026-12-16T13:00:00.000Z');
    expect(stopWhy({ paused: true })).toBe('pause file on');
    expect(stopWhy({ paused: 1 })).toBe('pause recorded');
  });

  it('names the same-tick gate reason beside the pause, and prefers both over the plain reason', () => {
    expect(stopWhy(status({ gate_reason: 'load 9.1 > 8', reason: 'ignored' }, { paused: true })))
      .toBe('pause file on; admission gate: load 9.1 > 8');
    expect(stopWhy(status({ admit: false, reason: 'operator stop' }))).toBe('operator stop');
  });

  it('derives the budget and cap clauses only when the dispatcher kept no reason text', () => {
    expect(stopWhy(status({ cap: 6, running: 6, claim_limit: 1 }, { launched_this_tick: ['RQ-A'] })))
      .toBe('launch budget spent: 1 launches reached claim_limit 1; fleet cap reached: running 6 >= cap 6');
  });

  it('never reads a stale admission block and answers null when nothing is recorded', () => {
    expect(stopWhy(status({ ts: 'older-tick', gate_reason: 'disk' }))).toBeNull();
    expect(stopWhy(status({ admit: false }))).toBeNull();
    expect(stopWhy({})).toBeNull();
  });

  it('flattens control characters and bounds dispatcher-authored text', () => {
    const why = stopWhy(status({ gate_reason: `line one\nline\u0007two\u2028${'x'.repeat(500)}` }))!;
    const flattened = (code: number): boolean => code < 32 || (code >= 127 && code <= 159) || code === 0x2028 || code === 0x2029;
    expect(Array.from(why).some(char => flattened(char.codePointAt(0)!))).toBe(false);
    expect(why.startsWith('admission gate: line one line two ')).toBe(true);
    expect(Array.from(why).length).toBeLessThanOrEqual(400);
    expect(why.endsWith('\u2026')).toBe(true);
  });
});
