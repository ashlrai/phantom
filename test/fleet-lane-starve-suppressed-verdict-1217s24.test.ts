import { afterEach, expect, it, vi } from 'vitest';
import { cmdFleetLaneStarve, type LaneStarveIo } from '../src/cli/fleet-lane-starve.js';

const now = Date.parse('2026-11-26T12:00:00Z');
const root = '/synthetic/lane-starve';
const savedRoot = process.env.ASHLR_RUNS_DIR;

afterEach(() => {
  vi.restoreAllMocks();
  if (savedRoot === undefined) delete process.env.ASHLR_RUNS_DIR;
  else process.env.ASHLR_RUNS_DIR = savedRoot;
});

async function run(status: unknown, args = ['--json']) {
  process.env.ASHLR_RUNS_DIR = root;
  vi.spyOn(Date, 'now').mockReturnValue(now);
  const output = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  output.mockClear();
  const io: LaneStarveIo = {
    read: async path => path === `${root}/queue/status.json` ? (status === null ? null : JSON.stringify(status)) :
      path === `${root}/queue/ready.tsv` ? 'RQ-OPEN-1\tphantom\tclaude-api\twork\t/prompt\t{"preferred_lane":null}' : null,
  };
  const code = await cmdFleetLaneStarve(args, io);
  return { code, lines: output.mock.calls.map(call => String(call[0])) };
}

const status = (extra: Record<string, unknown> = {}, queued = 4) => ({
  last_tick: new Date(now).toISOString(),
  lanes: { 'claude-api': { running: 1, target: 3, queued } },
  ...extra,
});

it.each([
  [{ paused: true }, 'admission_stopped', 'pause file on'],
  [{ admission: { gate_reason: 'disk guard' } }, 'admission_stopped', 'admission gate: disk guard'],
  [{ admission: { cap: 3, running: 3 } }, 'global_admission', 'fleet cap reached: running 3 >= cap 3'],
])('returns 2 for suppressed JSON and text evidence (%#)', async (extra, stop, why) => {
  const json = await run(status(extra));
  expect(json.code).toBe(2);
  expect(JSON.parse(json.lines[0]!)).toMatchObject({
    schema: 'fleet.lane-starve.v1', readOnly: true, lanes: [], open_rows: 1,
    admission_closed: true, fleet_stop: stop, fleet_stop_why: why,
  });
  const text = await run(status(extra), []);
  expect(text.code).toBe(2);
  expect(text.lines.join('\n')).toContain('lane verdicts suppressed');
  expect(text.lines.join('\n')).toContain(why);
  expect(text.lines.join('\n')).not.toContain('No starved lanes.');
});

it.each([0, 4])('retains evaluated exit codes with and without a spent launch budget (queued %i)', async queued => {
  for (const extra of [{}, { launched_this_tick: ['RQ-A'], admission: { claim_limit: 1 } }]) {
    const result = await run(status(extra, queued));
    const report = JSON.parse(result.lines[0]!);
    expect(result.code).toBe(queued ? 1 : 0);
    expect(report.admission_closed).toBe(false);
    expect(report.lanes).toHaveLength(queued ? 1 : 0);
    if ('admission' in extra) expect(report.fleet_stop).toBe('global_admission');
  }
});

it.each([null, {}, status({ last_tick: 'invalid' }), status({ last_tick: new Date(now - 60_001).toISOString() })])(
  'keeps missing, invalid and stale status unsuccessful (%#)', async input => {
    const result = await run(input);
    expect(result.code).toBe(2);
    expect(JSON.parse(result.lines[0]!).error).toBeTruthy();
  },
);

it('documents the suppressed exit in help', async () => {
  const result = await run(null, ['--help']);
  expect(result.code).toBe(0);
  expect(result.lines.join('\n')).toContain('suppressed lane evaluation');
  expect(result.lines.join('\n')).toContain('exits 2');
});
