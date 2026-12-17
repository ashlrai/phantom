import { expect, it, vi } from 'vitest';
import { diskForecast } from '../src/core/fleet/disk-forecast.js';
import { cmdFleetDiskForecast } from '../src/cli/fleet-disk-forecast.js';
import { FLEET_SUBCOMMAND_LOADERS } from '../src/cli/fleet-subcommand-registry.js';

const history = JSON.stringify([{ at: 1000, free_gb: 250 }, { at: 4600, free_gb: 200 }]);
const jobs = [JSON.stringify({ job: 'a', event: 'launch', ts: new Date(2000 * 1000).toISOString() }),
  JSON.stringify({ job: 'a', event: 'launch', ts: new Date(2000 * 1000).toISOString() })].join('\n');

it('projects the 150 GB free threshold from storage history and counts distinct launches', () => {
  expect(diskForecast(history, jobs, 4600000)).toMatchObject({ status: 'projected', samples: 2, freeGb: 200,
    consumptionGbPerHour: 50, hoursUntilThreshold: 1, crossingAt: new Date(8200 * 1000).toISOString(), launchedJobs: 1,
    confidence: 'low', growthByCategory: null });
});
it('keeps the newest reading but does not extrapolate across a gap longer than 12 hours', () => {
  const samples = [{ at: 0, free_gb: 320 }, { at: 46800, free_gb: 220 }, { at: 46801, free_gb: 130 }];
  expect(diskForecast(JSON.stringify(samples), null, 46800000)).toMatchObject({ status: 'unknown', samples: 1,
    confidence: 'unknown', freeGb: 220, hoursUntilThreshold: null });
});
it('uses the rebound and subsequent readings instead of the old falling trend', () => {
  const samples = [{ at: 0, free_gb: 280 }, { at: 3600, free_gb: 180 }, { at: 4200, free_gb: 240 }];
  expect(diskForecast(JSON.stringify(samples), null, 4200000)).toMatchObject({ status: 'not-falling', samples: 2,
    confidence: 'low', crossingAt: null });
  samples.push({ at: 4800, free_gb: 230 });
  expect(diskForecast(JSON.stringify(samples), null, 4800000)).toMatchObject({ status: 'projected', samples: 2,
    consumptionGbPerHour: 60, hoursUntilThreshold: 80 / 60, observedFrom: new Date(4200000).toISOString() });
});
it('catches a rapid recent drop and returns only measured aggregate growth', () => {
  const samples = [350, 190, 180, 170, 160].map((free_gb, i) => ({ at: i ? 12000 + i * 600 : 3600, free_gb,
    sizes_gb: { '/private/Projects/ashlrai/wt/hidden-job': 4 + 3 * i, '/private/.ashlr-runs/wt': 8 - i,
      '/private/.ashlr-runs/logs': i, '/private/.ashlr-runs/cache': i === 1 ? null : 1000,
      '/private/other': i * 1000, ...(i === 4 ? { '/private/Projects/ashlrai/wt/new-job': 1000 } : {}) } }));
  const report = diskForecast(JSON.stringify(samples), jobs, 14400000);
  expect(report).toMatchObject({ status: 'projected', samples: 4, confidence: 'high', launchedJobs: 0,
    consumptionGbPerHour: 60, hoursUntilThreshold: 1 / 6, crossingAt: new Date(15000000).toISOString() });
  expect(report.growthByCategory).toEqual([{ category: 'worktrees', gbPerHour: 12 }, { category: 'logs', gbPerHour: 6 }]);
  expect(JSON.stringify(report)).not.toContain('/private');
  expect(diskForecast(JSON.stringify(samples), null, 18000000).confidence).toBe('low');
  samples[2]!.free_gb = 171;
  expect(diskForecast(JSON.stringify(samples), null, 14400000).confidence).toBe('low');
});
it('reports unknown, reached, and non-falling evidence without inventing a crossing', () => {
  expect(diskForecast(null, null)).toMatchObject({ status: 'unknown', freeGb: null });
  expect(diskForecast(JSON.stringify([{ at: 1, free_gb: 200 }]), null)).toMatchObject({ status: 'unknown', hoursUntilThreshold: null });
  expect(diskForecast(JSON.stringify([{ at: 1, free_gb: 150 }]), null)).toMatchObject({ status: 'reached', hoursUntilThreshold: 0 });
  expect(diskForecast(JSON.stringify([{ at: 1, free_gb: 200 }, { at: 2, free_gb: 210 }]), null)).toMatchObject({ status: 'not-falling', launchedJobs: null });
  expect(diskForecast('invalid', jobs)).toMatchObject({ status: 'unknown' });
});
it('exposes typed JSON through the CLI and rejects invalid options', async () => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    expect(await cmdFleetDiskForecast(['--storage', '/missing/forecast', '--json'])).toBe(0);
    expect(JSON.parse(log.mock.calls[0]![0] as string)).toMatchObject({ schema: 'fleet.disk-forecast.v1', status: 'unknown' });
    expect(await cmdFleetDiskForecast(['--bad'])).toBe(2);
    expect(typeof (await FLEET_SUBCOMMAND_LOADERS['disk-forecast']!()).cmdFleetDiskForecast).toBe('function');
  } finally { log.mockRestore(); error.mockRestore(); }
});
