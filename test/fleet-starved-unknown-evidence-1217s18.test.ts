import { afterEach, describe, expect, it, vi } from 'vitest';
import { cmdFleetStarved, type FleetStarvedLanesReader } from '../src/cli/fleet-starved.js';

const now = Date.parse('2026-12-17T12:01:00Z');
const measured: FleetStarvedLanesReader = async () => ({ lanes: {}, waiting_elsewhere: 0, open_rows: 0 });
const missing: FleetStarvedLanesReader = async () => null;
const rejected: FleetStarvedLanesReader = async () => { throw new Error('unavailable'); };
const status = (queued = 0, last_tick = '2026-12-17T12:00:00Z') => ({
  schema: 'dispatchd.status.v1', last_tick, admission: { running: 0, cap: 4, reason: null },
  lanes: { 'fake-host': { running: 0, target: 4, queued } },
});

afterEach(() => vi.restoreAllMocks());

async function run(value: unknown, lanes: FleetStarvedLanesReader, json: boolean) {
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  const code = await cmdFleetStarved(json ? ['--json'] : [], async () => JSON.stringify(value), lanes, now);
  const output = String(log.mock.calls.at(-1)?.[0]);
  log.mockRestore();
  return { code, output };
}

describe('fleet starved unknown supplemental evidence', () => {
  for (const [name, lanes] of [['null', missing], ['rejected', rejected]] as const) {
    for (const json of [true, false]) {
      it(`${name} evidence exits unknown in ${json ? 'JSON' : 'text'}`, async () => {
        const result = await run(status(), lanes, json);
        expect(result.code).toBe(2);
        if (json) {
          expect(JSON.parse(result.output)).toMatchObject({ starved_lanes: null, waiting_elsewhere: null, open_rows: null });
        } else {
          expect(result.output).toContain('Ready-row/starvation evidence is unavailable');
          expect(result.output).toContain('verdict is unknown');
          expect(result.output).not.toMatch(/all.clear|no starvation/i);
        }
      });
    }
  }

  it('gives unknown precedence over a measured red backlog', async () => {
    const result = await run(status(10), missing, true);
    expect(result.code).toBe(2);
    expect(JSON.parse(result.output)).toMatchObject({ status: 'red', starved_lanes: null });
  });

  it('returns success for fully measured healthy evidence', async () => {
    const result = await run(status(), measured, true);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.output)).toMatchObject({ status: 'ok', starved_lanes: [] });
  });

  it('returns red for fully measured starvation', async () => {
    const result = await run(status(10), measured, true);
    expect(result.code).toBe(1);
    expect(JSON.parse(result.output)).toMatchObject({ status: 'red', starved_lanes: [] });
  });

  it('returns unknown for stale status', async () => {
    const result = await run(status(0, '2026-12-17T11:00:00Z'), measured, true);
    expect(result.code).toBe(2);
    expect(JSON.parse(result.output).statusFresh).toBe(false);
  });

  it('returns unknown for malformed status', async () => {
    const result = await run({ admission: 'invalid', lanes: {} }, measured, true);
    expect(result.code).toBe(2);
    expect(JSON.parse(result.output)).toHaveProperty('error');
  });
});
