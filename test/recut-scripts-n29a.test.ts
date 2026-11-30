import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { cmdLanes } from '../src/cli/lanes.js';

it('preserves observed lane values while omitting the private status fields', async () => {
  const runsDir = await mkdtemp(join(tmpdir(), 'recut-scripts-n29a-'));
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  try {
    const queue = join(runsDir, 'queue');
    await mkdir(queue);
    const lastTick = '2026-11-11T12:00:00Z';
    const operatorMarker = 'fixture-operator-value';
    const laneMarker = 'fixture-lane-value';
    await writeFile(join(queue, 'status.json'), JSON.stringify({
      schema: 'dispatchd.status.v1',
      last_tick: lastTick,
      paused: null,
      mem_free_pct: 55,
      operator_secret: operatorMarker,
      lanes: {
        'fixture-lane': { running: 0, target: 2, queued: 1, held: false, healthy: false, api_token: laneMarker },
      },
    }));

    expect(await cmdLanes(['--json'], { runsDir })).toBe(0);
    expect(log).toHaveBeenCalledTimes(1);
    const output = log.mock.calls[0]![0] as string;
    expect(JSON.parse(output)).toMatchObject({
      schema: 'lanes.dispatchd.v1',
      sourceState: 'healthy',
      lastTick,
      lanes: [{ lane: 'fixture-lane', running: 0, target: 2, queued: 1, held: false, healthy: false }],
    });
    for (const privateText of ['"operator_secret"', '"api_token"', operatorMarker, laneMarker]) {
      expect(output).not.toContain(privateText);
    }
  } finally {
    log.mockRestore();
    await rm(runsDir, { recursive: true, force: true });
  }
});
