import { describe, expect, it } from 'vitest';
import {
  buildDeliveryReport,
  buildDiskTrendReport,
  buildGuardianFreshnessReport,
  buildHomeFleetHealthReport,
  buildQueueAgeReport,
  diskTrendText,
  guardianFreshnessText,
  queueAgeText,
} from '../src/core/fleet/home-health.js';

const NOW = Date.parse('2026-11-17T12:00:00Z');
const epoch = (minutesAgo: number) => Math.floor((NOW - minutesAgo * 60_000) / 1000);

describe('home fleet health helpers', () => {
  it('distinguishes zero merges from missing telemetry and calls queued work stalled delivery', () => {
    const queueAge = buildQueueAgeReport({
      state: 'healthy',
      text: `- READY RQ-ALPHA (P1, pool=claude, tier=work, repo=phantom, enq=${epoch(45)}): task\n- READY RQ-BRAVO (P1, pool=claude, tier=work, repo=phantom, enq=${epoch(10)}): task`,
    }, NOW);
    expect(queueAge).toMatchObject({ state: 'known', queuedJobs: 2, oldestReadySeconds: 2700, unknownAgeJobs: 0 });
    expect(buildDeliveryReport({ mergedLastHour: 0, mergedReason: null, queueAge })).toMatchObject({
      state: 'stalled', queuedJobs: 2, oldestReadySeconds: 2700,
      summary: 'No PR merged in the last hour, and 2 queued jobs are waiting. Oldest wait: 45m 0s.',
    });
    expect(buildDeliveryReport({ mergedLastHour: null, mergedReason: 'The job metrics file could not be read.', queueAge })).toMatchObject({
      state: 'unknown', mergesLastHour: null,
      summary: 'Delivery is unknown: The job metrics file could not be read.',
    });
  });

  it('keeps incomplete queue age separate from a known oldest wait', () => {
    const queueAge = buildQueueAgeReport({
      state: 'healthy',
      text: `- READY RQ-ALPHA (P1, pool=claude, tier=work, repo=phantom, enq=${epoch(45)}): task\n- READY RQ-BRAVO (P1, pool=claude, tier=work, repo=phantom): unstamped`,
    }, NOW);
    expect(queueAge).toMatchObject({ state: 'partial', queuedJobs: 2, oldestReadySeconds: 2700, unknownAgeJobs: 1 });
    expect(queueAgeText(queueAge)).toBe('oldest ready job 45m 0s across 2 queued jobs; 1 queued job has no enqueue stamp yet.');
    expect(buildDeliveryReport({ mergedLastHour: 0, mergedReason: null, queueAge })).toMatchObject({
      state: 'unknown', queueAgeState: 'partial',
      summary: 'No PR merged in the last hour, but queue age is incomplete: 1 queued job has no enqueue stamp yet.',
    });
  });

  it('reports quiet delivery when nothing is queued and nothing merged', () => {
    const queueAge = buildQueueAgeReport({ state: 'healthy', text: '' }, NOW);
    expect(queueAge).toMatchObject({ state: 'known', queuedJobs: 0, oldestReadySeconds: null, unknownAgeJobs: 0 });
    expect(buildDeliveryReport({ mergedLastHour: 0, mergedReason: null, queueAge })).toMatchObject({
      state: 'quiet', queuedJobs: 0,
      summary: 'No PR merged in the last hour, and no queued work is waiting.',
    });
  });

  it('keeps guardian missing evidence distinct from freshness states', () => {
    expect(buildGuardianFreshnessReport(null)).toEqual({
      state: 'unknown', reason: 'The guardian freshness could not be read.', freshness: null, statusAt: null, ageSeconds: null, maxAgeSeconds: null,
    });
    const known = buildGuardianFreshnessReport({
      v: 1, readOnly: true, status: 'stale', statusAt: '2026-11-17T11:00:00.000Z', ageSeconds: 3600, maxAgeSeconds: 1800,
    });
    expect(known).toMatchObject({ state: 'known', freshness: 'stale', ageSeconds: 3600 });
    expect(guardianFreshnessText(known)).toBe('stale, 1h 0m old (limit 30m 0s)');
  });

  it('reports disk trend and leaves unreadable samples unknown', () => {
    expect(buildDiskTrendReport(null, NOW)).toMatchObject({ state: 'unknown', reason: 'The free-disk trend could not be read.' });
    const disk = buildDiskTrendReport([
      { at: Math.floor((NOW - 3 * 3_600_000) / 1000), freeGb: 220 },
      { at: Math.floor((NOW - 2 * 3_600_000) / 1000), freeGb: 215 },
      { at: Math.floor((NOW - 1 * 3_600_000) / 1000), freeGb: 210 },
      { at: Math.floor(NOW / 1000), freeGb: 205 },
    ], NOW);
    expect(disk).toMatchObject({ state: 'known', freeGb: 205, direction: 'falling', gbPerHour: 5, hoursToFloor: 21, samples: 4 });
    expect(diskTrendText(disk)).toBe('free disk 205 GB, falling 5.0 GB an hour, about 21 hours to the 100 GB floor');
  });

  it('builds the typed health bundle with plain words for human surfaces', () => {
    const report = buildHomeFleetHealthReport({
      mergedLastHour: 0,
      mergedReason: null,
      sources: {
        queue: { state: 'healthy', text: `- READY RQ-ALPHA (P1, enq=${epoch(45)}): task` },
        guardian: { v: 1, readOnly: true, status: 'fresh', statusAt: '2026-11-17T11:55:00.000Z', ageSeconds: 300, maxAgeSeconds: 1800 },
        diskSamples: [
          { at: Math.floor((NOW - 2 * 3_600_000) / 1000), freeGb: 210 },
          { at: Math.floor((NOW - 1 * 3_600_000) / 1000), freeGb: 205 },
          { at: Math.floor(NOW / 1000), freeGb: 200 },
        ],
      },
      now: NOW,
    });
    expect(report).toMatchObject({
      schema: 'home.fleet-health.v1',
      queueAge: { state: 'known', queuedJobs: 1, oldestReadySeconds: 2700 },
      guardianFreshness: { state: 'known', freshness: 'fresh' },
      diskTrend: { state: 'known', direction: 'falling', freeGb: 200 },
      delivery: { state: 'stalled', queuedJobs: 1, oldestReadySeconds: 2700 },
    });
  });
});
