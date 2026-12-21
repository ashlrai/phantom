import { describe, expect, it } from 'vitest';
import { telemetryFreshness } from '../src/core/fleet/runs-dir-state.js';

const NOW = Date.parse('2026-12-21T12:00:00.000Z');
const HOUR = 3_600_000;
const ago = (ms: number): string => new Date(NOW - ms).toISOString();

describe('telemetryFreshness', () => {
  it('calls a reading inside the window fresh and reports its age', () => {
    const at = ago(5 * 60_000);
    expect(telemetryFreshness('healthy', at, 'tick', NOW, HOUR)).toEqual({
      state: 'fresh', observedAt: at, observedVia: 'tick', ageMs: 5 * 60_000, maxAgeMs: HOUR,
    });
  });

  it('treats a reading exactly at the window edge as fresh and one millisecond past it as stale', () => {
    expect(telemetryFreshness('healthy', ago(HOUR), 'file', NOW, HOUR).state).toBe('fresh');
    expect(telemetryFreshness('healthy', ago(HOUR + 1), 'file', NOW, HOUR).state).toBe('stale');
  });

  it('treats a reading stamped right now as fresh with zero age', () => {
    const result = telemetryFreshness('healthy', ago(0), 'event', NOW, HOUR);
    expect(result.state).toBe('fresh');
    expect(result.ageMs).toBe(0);
  });

  it('flags a timestamp from the future instead of reporting a negative age', () => {
    const at = new Date(NOW + 1_000).toISOString();
    expect(telemetryFreshness('healthy', at, 'tick', NOW, HOUR)).toMatchObject({ state: 'future', ageMs: null, observedAt: at });
    expect(telemetryFreshness('degraded', at, 'tick', NOW, HOUR).state).toBe('future');
  });

  it('reports missing for a missing source whatever timestamp it carries', () => {
    expect(telemetryFreshness('missing', null, null, NOW, HOUR)).toEqual({
      state: 'missing', observedAt: null, observedVia: null, ageMs: null, maxAgeMs: HOUR,
    });
    expect(telemetryFreshness('missing', ago(1_000), 'file', NOW, HOUR).state).toBe('missing');
    expect(telemetryFreshness('missing', new Date(NOW + HOUR).toISOString(), 'file', NOW, HOUR).state).toBe('missing');
  });

  it('keeps a degraded source degraded even when its last reading is recent', () => {
    expect(telemetryFreshness('degraded', ago(1_000), 'file', NOW, HOUR)).toMatchObject({ state: 'degraded', ageMs: 1_000 });
    expect(telemetryFreshness('degraded', null, null, NOW, HOUR).state).toBe('degraded');
  });

  it('calls a healthy source with no usable timestamp undated', () => {
    expect(telemetryFreshness('healthy', null, null, NOW, HOUR)).toMatchObject({ state: 'undated', ageMs: null });
    expect(telemetryFreshness('healthy', 'not a date', 'file', NOW, HOUR)).toMatchObject({ state: 'undated', ageMs: null, observedAt: 'not a date' });
  });
});
