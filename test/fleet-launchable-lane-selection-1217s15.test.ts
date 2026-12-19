import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cmdFleetLaunchable } from '../src/cli/fleet-launchable.js';

let root: string;
let queue: string;
const original = process.env.ASHLR_RUNS_DIR;
let log: ReturnType<typeof vi.spyOn>;
let err: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'launchable-lane-'));
  queue = join(root, 'queue');
  mkdirSync(queue);
  process.env.ASHLR_RUNS_DIR = root;
  log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => {
  if (original === undefined) delete process.env.ASHLR_RUNS_DIR;
  else process.env.ASHLR_RUNS_DIR = original;
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});
const status = (lanes: unknown, tick: Record<string, unknown> = {}) => writeFileSync(join(queue, 'status.json'), JSON.stringify({
  schema: 'dispatchd.status.v1', last_tick: new Date().toISOString(), ...tick, lanes,
}));
// slots.json advertising each named lane as a fully-capable work lane, so
// the market replay measures supply: an unmeasured market is an unknown
// verdict (exit 2), never a measured 0 or 1 (see fleet-launchable.test.ts).
const marketSlots = (...lanes: string[]) => writeFileSync(join(queue, 'slots.json'), JSON.stringify(
  Object.fromEntries(lanes.map(lane => [lane, { tiers: ['fast', 'mid', 'work', 'frontier'], cost_class: 'included' }]))));
// Dispatcher dialect: job, repo, lane, tier, prompt[, requirements].
const row = (id: string, lane: string, prompt: string) => [id, 'repo', lane, 'work', prompt].join('\t');
const report = () => JSON.parse(String(log.mock.calls.at(-1)?.[0]));
const text = () => log.mock.calls.map((call: unknown[]) => String(call[0])).join('\n');

describe('fleet launchable --lane', () => {
  it('reports only the selected lane and its own exit verdict', async () => {
    const prompt = join(root, 'prompt.md');
    writeFileSync(prompt, 'task');
    // alpha is supplied (2 free, 2 hinted rows), beta is starved (3 free,
    // 1 hinted row) — the fleet verdict is 1 on beta's account alone.
    status({ alpha: { target: 2, running: 0 }, beta: { target: 3, running: 0 } });
    marketSlots('alpha', 'beta');
    writeFileSync(join(queue, 'ready.tsv'), [
      row('RQ-A1', 'alpha', prompt), row('RQ-A2', 'alpha', prompt),
      row('RQ-B1', 'beta', prompt), row('RQ-OPEN', '', prompt),
    ].join('\n'));
    expect(await cmdFleetLaunchable(['--json'])).toBe(1);
    expect(report()).toMatchObject({ openRows: 1, lanes: [
      { lane: 'alpha', free: 2, launchable: 2 },
      { lane: 'beta', free: 3, launchable: 1 },
    ] });
    expect(report()).not.toHaveProperty('selection');
    // Selecting the healthy lane is not failed by the unrelated starved one.
    for (const args of [['--lane', 'alpha', '--json'], ['--json', '--lane=alpha'], ['--lane=alpha', '--json']]) {
      log.mockClear();
      expect(await cmdFleetLaunchable(args)).toBe(0);
      expect(report()).toMatchObject({
        selection: { lane: 'alpha' }, openRows: 1,
        lanes: [{ lane: 'alpha', free: 2, launchable: 2 }],
      });
      expect(report().lanes).toHaveLength(1);
    }
    // The starved lane keeps its own verdict; openRows stays the fleet-wide
    // lane-open count, never the selected lane's verified supply.
    expect(await cmdFleetLaunchable(['--lane', 'beta', '--json'])).toBe(1);
    expect(report()).toMatchObject({
      selection: { lane: 'beta' }, openRows: 1,
      lanes: [{ lane: 'beta', free: 3, launchable: 1 }],
    });
  });
  it('keeps the measured market verdict and rejection codes on the selected lane', async () => {
    const prompt = join(root, 'prompt.md');
    writeFileSync(prompt, 'task');
    status({ claude: { target: 1, running: 0 }, 'codex-personal': { target: 2, running: 0 } });
    writeFileSync(join(queue, 'slots.json'), '{}');
    // codex-personal's weekly quota is spent: its hinted row is market-
    // rejected quota_exhausted, so the lane reads starved on evidence.
    writeFileSync(join(queue, 'budget-overrides.json'), JSON.stringify({ 'codex-personal': { weekly_used_pct: 100 } }));
    writeFileSync(join(queue, 'ready.tsv'), [
      row('RQ-CL', 'claude', prompt), row('RQ-CP', 'codex-personal', prompt),
    ].join('\n'));
    expect(await cmdFleetLaunchable(['--json'])).toBe(1);
    expect(report()).toMatchObject({ marketMeasured: true, lanes: [
      { lane: 'claude', free: 1, launchable: 1, blocked: {} },
      { lane: 'codex-personal', free: 2, launchable: 0, blocked: { quota_exhausted: 1 } },
    ] });
    // The supplied lane's selection verdict ignores codex-personal's block.
    expect(await cmdFleetLaunchable(['--lane', 'claude', '--json'])).toBe(0);
    expect(report()).toMatchObject({ selection: { lane: 'claude' }, lanes: [
      { lane: 'claude', free: 1, launchable: 1, blocked: {} },
    ] });
    // Text mode names the selection and keeps the rejection codes.
    expect(await cmdFleetLaunchable(['--lane=codex-personal'])).toBe(1);
    const out = text();
    expect(out).toContain('Selected lane: codex-personal');
    expect(out).toContain('codex-personal: 0 launchable, 2 free slots (0/2 running); blocked quota_exhausted 1');
    expect(out).not.toContain('claude:');
  });
  it('keeps exit 2 on a stale snapshot regardless of selection', async () => {
    const prompt = join(root, 'prompt.md');
    writeFileSync(prompt, 'task');
    const stale = new Date(Date.now() - 10 * 60_000).toISOString();
    status({ alpha: { target: 1, running: 0 } }, { last_tick: stale });
    writeFileSync(join(queue, 'ready.tsv'), row('RQ-ONE', 'alpha', prompt));
    for (const args of [['--json'], ['--lane=alpha'], ['--lane', 'alpha', '--json']]) {
      log.mockClear();
      expect(await cmdFleetLaunchable(args)).toBe(2);
    }
    expect(report()).toMatchObject({ statusFresh: false, statusAsOf: stale, selection: { lane: 'alpha' }, lanes: [
      { lane: 'alpha', free: 1, launchable: 1 },
    ] });
    log.mockClear();
    expect(await cmdFleetLaunchable(['--lane', 'alpha'])).toBe(2);
    const out = text();
    expect(out).toContain('Selected lane: alpha');
    expect(out).toContain(`Status snapshot is stale: last dispatcher tick ${stale}`);
  });
  it('exits 2 on an unknown lane with a bounded error and no lane fallback', async () => {
    const prompt = join(root, 'prompt.md');
    writeFileSync(prompt, 'task');
    status({ alpha: { target: 1, running: 0 }, idle: { target: 0, running: 0 } });
    marketSlots('alpha', 'idle');
    writeFileSync(join(queue, 'ready.tsv'), row('RQ-ONE', 'alpha', prompt));
    log.mockClear();
    expect(await cmdFleetLaunchable(['--lane', 'ghost', '--json'])).toBe(2);
    expect(report()).toMatchObject({ schema: 'fleet.launchable.v1', readOnly: true });
    expect(report().error).toContain('Unknown lane "ghost"');
    expect(report().error).toContain('alpha');
    expect(report()).not.toHaveProperty('lanes');
    // Text mode prints the same bounded error, still exit 2.
    log.mockClear();
    expect(await cmdFleetLaunchable(['--lane=ghost'])).toBe(2);
    expect(text()).toContain('Unknown lane "ghost"');
    // A real lane with zero jobs is a normal report, distinguishable from
    // the unknown-lane error above.
    expect(await cmdFleetLaunchable(['--lane', 'idle', '--json'])).toBe(0);
    expect(report()).toMatchObject({ selection: { lane: 'idle' }, lanes: [
      { lane: 'idle', free: 0, launchable: 0 },
    ] });
    expect(report()).not.toHaveProperty('error');
  });
  it('refuses missing, blank, duplicate and unknown selectors before any read', async () => {
    // No status.json at all: a usage refusal must fire before the status
    // read, so the error names usage, never the missing queue file.
    for (const args of [
      ['--lane'], ['--lane='], ['--lane', ''], ['--lane', '   '],
      ['--lane', '--json'], ['--lane', 'alpha', '--lane', 'beta'],
      ['--lane=alpha', '--lane=beta'], ['--lane', 'alpha', '--lane=alpha'],
      ['--bogus'], ['extra', '--lane', 'alpha'], ['--json', '--json', '--lane', 'alpha'],
    ]) {
      log.mockClear();
      err.mockClear();
      expect(await cmdFleetLaunchable(args)).toBe(2);
      expect(String(err.mock.calls[0]?.[0])).toContain('Usage: ashlr fleet launchable');
      if (args.includes('--json')) {
        // --json consumers get the report envelope on stdout, never the
        // stderr usage text.
        expect(JSON.parse(String(log.mock.calls[0]?.[0]))).toMatchObject({
          schema: 'fleet.launchable.v1', readOnly: true,
          error: expect.stringContaining('Usage: ashlr fleet launchable'),
        });
      } else {
        // Text refusals print nothing to stdout.
        expect(log).not.toHaveBeenCalled();
      }
    }
    // --help still wins anywhere in argv.
    expect(await cmdFleetLaunchable(['--lane', 'alpha', '--help'])).toBe(0);
  });
});
