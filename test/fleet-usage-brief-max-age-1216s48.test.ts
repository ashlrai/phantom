import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cmdFleetUsageBrief, USAGE_BRIEF_SCHEMA } from '../src/cli/fleet-usage-brief.js';
import type { UsageHistoryV1 } from '../src/core/fleet/usage-history.js';

const now = '2026-12-16T12:00:00.000Z';
const row = (pool: string, observed_at: string | null) => ({ pool, observed_at });
const history = (pools: ReturnType<typeof row>[], source_state = 'healthy') =>
  ({ generated_at: now, source_state, pools } as unknown as UsageHistoryV1);
let log: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  vi.useFakeTimers(); vi.setSystemTime(new Date(now));
  log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });
const doc = () => JSON.parse(String(log.mock.calls.at(-1)![0]));

describe('usage brief freshness budget', () => {
  it('uses an inclusive boundary and preserves source state in either JSON order', async () => {
    const read = vi.fn(async () => history([row('a', '2026-12-16T11:59:00.000Z')], 'degraded'));
    for (const args of [['--json', '--max-age-seconds', '60'], ['--max-age-seconds', '60', '--json']]) {
      expect(await cmdFleetUsageBrief(args, read)).toBe(1);
      expect(doc()).toMatchObject({ source_state: 'degraded', freshness: { maxAgeSeconds: 60, evaluatedAt: now,
        satisfied: true, pools: [{ pool: 'a', ageSeconds: 60, satisfied: true }] } });
    }
    expect(await cmdFleetUsageBrief(['--max-age-seconds', '60', '--json'], async () => history([row('a', '2026-12-16T11:59:00.000Z')]))).toBe(0);
  });

  it('reports stale and unknown observations, ignores unrelated pools for a selection', async () => {
    const read = vi.fn(async () => history([row('fresh', now), row('old', '2026-12-16T11:58:59.999Z'),
      row('missing', null), row('invalid', 'invalid'), row('future', '2026-12-16T12:00:00.001Z')]));
    expect(await cmdFleetUsageBrief(['--max-age-seconds', '60', '--json'], read)).toBe(1);
    expect(doc().freshness).toMatchObject({ satisfied: false, pools: [
      { pool: 'fresh', ageSeconds: 0, satisfied: true }, { pool: 'future', ageSeconds: null, satisfied: false },
      { pool: 'invalid', ageSeconds: null, satisfied: false }, { pool: 'missing', ageSeconds: null, satisfied: false },
      { pool: 'old', ageSeconds: 60.001, satisfied: false },
    ] });
    expect(await cmdFleetUsageBrief(['--pool', 'fresh', '--max-age-seconds', '60', '--json'], read)).toBe(0);
    expect(doc().freshness.pools).toEqual([{ pool: 'fresh', ageSeconds: 0, satisfied: true }]);
    log.mockClear();
    expect(await cmdFleetUsageBrief(['--max-age-seconds', '60'], read)).toBe(1);
    const output = log.mock.calls.map(c => String(c[0])).join('\n');
    expect(output).toContain('Pool old: freshness stale.');
    expect(output).toContain('Pool future: freshness unknown.');
  });

  it('fails empty and truncated briefings without changing no-flag behavior', async () => {
    const empty = async () => history([]);
    expect(await cmdFleetUsageBrief(['--json'], empty)).toBe(0);
    expect(doc().freshness).toBeUndefined();
    expect(await cmdFleetUsageBrief(['--json', '--max-age-seconds', '1'], empty)).toBe(1);
    expect(doc().freshness).toMatchObject({ satisfied: false, pools: [] });
    const many = async () => history(Array.from({ length: 41 }, (_, i) => row(`pool-${i}`, now)));
    expect(await cmdFleetUsageBrief(['--json', '--max-age-seconds', '1'], many)).toBe(1);
    expect(doc()).toMatchObject({ truncated: true, freshness: { satisfied: true } });
  });

  it('refuses malformed or mixed help arguments before reading', async () => {
    const read = vi.fn(async () => history([]));
    for (const args of [['--max-age-seconds'], ['--max-age-seconds', '1.5'], ['--max-age-seconds', '-1'],
      ['--max-age-seconds', '0'], ['--max-age-seconds', '9007199254740992'],
      ['--max-age-seconds', '1', '--max-age-seconds', '2'], ['--help', '--max-age-seconds', '1']]) {
      expect(await cmdFleetUsageBrief([...args, '--json'], read)).toBe(2);
      expect(doc()).toMatchObject({ schema: USAGE_BRIEF_SCHEMA, error: expect.stringContaining('Usage:') });
    }
    expect(read).not.toHaveBeenCalled();
  });
});
