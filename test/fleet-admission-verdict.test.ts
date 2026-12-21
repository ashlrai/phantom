import { describe, expect, it } from 'vitest';
import { fleetAdmissionVerdict } from '../src/core/fleet/admission-verdict.js';

describe('fleetAdmissionVerdict', () => {
  it('is open when nothing blocks admission', () => {
    expect(fleetAdmissionVerdict({ atCap: false })).toEqual({ atCap: false, closed: false, nonCapClosed: false });
    expect(fleetAdmissionVerdict({ atCap: false, admit: true, decision: 'go', gateReason: null, paused: false }))
      .toEqual({ atCap: false, closed: false, nonCapClosed: false });
  });

  it('closes on the cap alone without calling it a non-cap block', () => {
    expect(fleetAdmissionVerdict({ atCap: true })).toEqual({ atCap: true, closed: true, nonCapClosed: false });
  });

  it('a stop verdict under the cap is a non-cap block, over the cap the cap explains it', () => {
    for (const stop of [{ admit: false }, { decision: 'stop' }]) {
      expect(fleetAdmissionVerdict({ atCap: false, ...stop })).toEqual({ atCap: false, closed: true, nonCapClosed: true });
      expect(fleetAdmissionVerdict({ atCap: true, ...stop })).toEqual({ atCap: true, closed: true, nonCapClosed: false });
    }
  });

  it('a gate reason or a pause outranks the cap', () => {
    expect(fleetAdmissionVerdict({ atCap: true, gateReason: 'load' })).toEqual({ atCap: true, closed: true, nonCapClosed: true });
    expect(fleetAdmissionVerdict({ atCap: true, paused: true })).toEqual({ atCap: true, closed: true, nonCapClosed: true });
    expect(fleetAdmissionVerdict({ atCap: false, gateReason: 'load' })).toMatchObject({ closed: true, nonCapClosed: true });
  });

  it('treats an empty gate reason and non-false admit values as absent', () => {
    expect(fleetAdmissionVerdict({ atCap: false, gateReason: '' })).toMatchObject({ closed: false });
    expect(fleetAdmissionVerdict({ atCap: false, admit: 0, decision: 'STOP' })).toMatchObject({ closed: false });
    expect(fleetAdmissionVerdict({ atCap: false, admit: undefined, paused: 0 })).toMatchObject({ closed: false });
  });
});
