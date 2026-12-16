/**
 * A lane no usage source has ever measured is UNKNOWN in the world model, not
 * stale. The sensor stamps such a lane observedAt = staleAfter = now, so it
 * used to project as "stale · just now" — 14 never-measured lanes on the owner's
 * Mac rendered as stale pills and escaped the "+N not measured yet" fold.
 * A lane that WAS measured and has aged out stays stale.
 */
import { describe, expect, it } from 'vitest';
import { presentUsageSensors } from '../src/core/usage/sensor-reading.js';
import { projectWorldModel } from '../src/core/world/project.js';

const NOW = Date.parse('2026-12-15T20:30:00.000Z');

function project(readings: unknown[]) {
  const sensors = presentUsageSensors(readings, NOW);
  return projectWorldModel({
    nowMs: NOW, sensors, sensorRows: sensors.lanes, roster: null, claims: null, busReadable: null, queue: null, ci: null,
    updatePhase: null, bottlenecks: null, bottlenecksObservedAt: null, stepsRemaining: null, stepsObservedAt: null, outcomes: null,
  });
}

describe('world model lane freshness', () => {
  it('projects an unmeasured lane as unknown', () => {
    const model = project([]);
    const unmeasured = model.sensors.lanes.filter(lane => lane.headroom.source === 'unmeasured');
    expect(unmeasured.length).toBeGreaterThan(0);
    for (const lane of unmeasured) {
      expect(lane.headroom.freshness, lane.lane).toBe('unknown');
      expect(lane.used.freshness, lane.lane).toBe('unknown');
    }
  });

  it('keeps a measured lane that aged out as stale', () => {
    const model = project([{
      lane: 'claude-max', observedAt: new Date(NOW - 9 * 3_600_000).toISOString(), source: 'claude-usage',
      staleAfter: new Date(NOW - 8 * 3_600_000).toISOString(), used: 10, limit: 100, unit: 'percent', resetAt: null,
    }]);
    expect(model.sensors.lanes.find(lane => lane.lane === 'claude-max')?.headroom.freshness).toBe('stale');
  });
});
