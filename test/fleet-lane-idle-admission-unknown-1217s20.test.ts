import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { cmdFleetLaneIdle } from '../src/cli/fleet-lane-idle.js';

const now = Date.parse('2026-12-17T12:00:00Z');
const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

it.each([
  ['missing cap', { running: 2 }, {}, 'global admission cap or running unknown', 2],
  ['invalid cap', { cap: 'invalid', running: 2 }, {}, 'global admission cap or running unknown', 2],
  ['missing running', { cap: 4 }, {}, 'global admission cap or running unknown', 2],
  ['invalid running', { cap: 4, running: -1 }, {}, 'global admission cap or running unknown', 2],
  ['at cap', { cap: 4, running: 4 }, {}, 'blocked by the global cap', 0],
  ['below cap', { cap: 4, running: 2 }, {}, 'queued work not launching', 0],
  ['held', {}, { held: true }, 'held', 0],
  ['empty', {}, { queued: 0 }, 'nothing queued', 0],
  ['closed', { gate_reason: 'maintenance' }, {}, 'admission closed (maintenance)', 0],
])('%s agrees in text and JSON without modifying the fixture', async (_name, admission, overrides, reason, exit) => {
  const root = await mkdtemp(join(tmpdir(), 'lane-idle-'));
  roots.push(root);
  const queue = join(root, 'queue');
  await mkdir(queue);
  const path = join(queue, 'status.json');
  const fixture = JSON.stringify({ schema: 'dispatchd.status.v1', last_tick: new Date(now).toISOString(),
    admission, lanes: { 'fake-host': { running: 0, target: 1, queued: 1, held: false, ...overrides } } });
  await writeFile(path, fixture);
  const output = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  const reader = (filename: string) => readFile(filename, 'utf8');
  vi.stubEnv('ASHLR_RUNS_DIR', root);
  try {
    expect(await cmdFleetLaneIdle([], reader, now)).toBe(exit);
    expect(output.mock.calls.at(-1)?.[0]).toBe(`fake-host: ${reason}`);
    expect(await cmdFleetLaneIdle(['--json'], reader, now)).toBe(exit);
    const report = JSON.parse(output.mock.calls.at(-1)?.[0] as string);
    expect(report.lanes[0].line).toBe(`fake-host: ${reason}`);
    expect(report.lanes[0].reason).toBe(reason.replace(' (maintenance)', ''));
    expect(await readFile(path, 'utf8')).toBe(fixture);
  } finally {
    vi.unstubAllEnvs();
  }
});
