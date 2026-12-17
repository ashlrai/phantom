import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cmdFleetQueueShape, queueShape } from '../src/cli/fleet-queue-shape.js';
import { FLEET_SUBCOMMAND_LOADERS } from '../src/cli/fleet-subcommand-registry.js';

let root: string;
let queueDir: string;
const slot = (target: number, held = false) => ({ target, floor: 0, ceiling: 64, held });
const ready = (id: string, pool: string, repo: string, status = 'READY') =>
  `${status}\t${id}\t${pool}\twork\t${repo}\tFixture job`;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'queue-shape-'));
  queueDir = join(root, 'queue');
  await mkdir(queueDir);
});
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

it('prints per-lane depth and blame repos in text mode', async () => {
  const lines = [
    ...Array.from({ length: 8 }, (_, i) => ready(`j-${i}`, 'devin', 'example/side-repo')),
    ...Array.from({ length: 3 }, (_, i) => ready(`p-${i}`, 'devin', 'example/phantom')),
    ready('c-1', 'codex', 'example/phantom'), ready('c-2', 'codex', 'example/phantom'),
    ready('x-1', 'devin', 'example/side-repo', 'CLAIMED'),
  ].join('\n');
  await writeFile(join(queueDir, 'ready.tsv'), lines);
  await writeFile(join(queueDir, 'slots.json'), JSON.stringify({
    devin: slot(3), codex: slot(4), paused: slot(0, true),
  }));
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  expect(await cmdFleetQueueShape(['--queue-dir', queueDir])).toBe(0);
  const out = log.mock.calls.map(call => String(call[0]));
  expect(out[0]).toMatch(/^devin {2}ready 11 \/ target 3 \(3\.7x\) {2}OVER-DEEP {2}top: example\/side-repo 73%, example\/phantom 27%$/);
  expect(out).toContain('codex  ready 2 / target 4 (0.5x)  top: example/phantom 100%');
  expect(out).toContain('paused  ready 0 / target 0 HELD');
});

it('emits the v1 JSON report and honours --factor', async () => {
  await writeFile(join(queueDir, 'ready.tsv'), [
    ...Array.from({ length: 5 }, (_, i) => ready(`j-${i}`, 'devin', 'example/side-repo')),
  ].join('\n'));
  await writeFile(join(queueDir, 'slots.json'), JSON.stringify({ devin: slot(2) }));
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  expect(await cmdFleetQueueShape(['--queue-dir', queueDir, '--json'])).toBe(0);
  const report = JSON.parse(String(log.mock.calls[0]![0]));
  expect(report).toMatchObject({ v: 1, totalReady: 5, totalTarget: 2, overDeep: [] });
  expect(report.lanes).toEqual([
    { lane: 'devin', ready: 5, target: 2, ratio: 2.5, overDeep: false, held: false,
      topRepos: [{ repo: 'example/side-repo', ready: 5, share: 1 }], oldestReadyAgeSeconds: null, untimedReady: 5 },
  ]);
  expect(await cmdFleetQueueShape(['--queue-dir', queueDir, '--json', '--factor', '2'])).toBe(0);
  expect(JSON.parse(String(log.mock.calls[1]![0])).overDeep).toEqual(['devin']);
});

it('shows each lane\'s oldest READY age in plain words and JSON; untimed rows are counted, not aged', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(Date.parse('2026-11-09T12:00:00Z'));
  await writeFile(join(queueDir, 'ready.tsv'), [
    'READY\tj-1\tdevin\tat=2026-11-09T09:00:00Z',
    'READY\tj-2\tdevin\tat=2026-11-09T11:59:30Z',
    'READY\tj-3\tdevin',
    'READY\tj-4\tcodex\tat=2026-11-09T11:58:00Z',
    'READY\tj-5\tcodex\tat=not-a-date',
  ].join('\n'));
  await writeFile(join(queueDir, 'slots.json'), JSON.stringify({ devin: slot(3), codex: slot(2) }));
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  expect(await cmdFleetQueueShape(['--queue-dir', queueDir])).toBe(0);
  const out = log.mock.calls.map(call => String(call[0]));
  expect(out.some(line => line.startsWith('devin  ready 3 / target 3 (1.0x)  oldest ready 3h  top: '))).toBe(true);
  expect(out.some(line => line.startsWith('codex  ready 2 / target 2 (1.0x)  oldest ready 2m  top: '))).toBe(true);
  expect(await cmdFleetQueueShape(['--queue-dir', queueDir, '--json'])).toBe(0);
  const report = JSON.parse(String(log.mock.calls.at(-1)![0]));
  expect(report.lanes).toEqual([
    expect.objectContaining({ lane: 'devin', ready: 3, oldestReadyAgeSeconds: 10800, untimedReady: 1 }),
    expect.objectContaining({ lane: 'codex', ready: 2, oldestReadyAgeSeconds: 120, untimedReady: 1 }),
  ]);
});

it('reports a missing ready.tsv as an empty queue, exit 0', async () => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  expect(await cmdFleetQueueShape(['--queue-dir', queueDir])).toBe(0);
  expect(log).toHaveBeenCalledWith('queue: missing (ready.tsv)');
});

it('answers --json with the report shape when ready.tsv is missing or unreadable', async () => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  // Missing source: still exit 0, but the reply is the v1 report, not prose.
  expect(await cmdFleetQueueShape(['--queue-dir', queueDir, '--json'])).toBe(0);
  expect(JSON.parse(String(log.mock.calls.at(-1)![0]))).toEqual({
    v: 1, sourceState: 'missing', totalReady: 0, openReady: 0, openRepos: [],
    totalTarget: 0, lanes: [], overDeep: [],
  });
  // Unreadable source (ready.tsv is a directory): degraded report, exit 1.
  await mkdir(join(queueDir, 'ready.tsv'));
  log.mockClear();
  expect(await cmdFleetQueueShape(['--queue-dir', queueDir, '--json'])).toBe(1);
  expect(JSON.parse(String(log.mock.calls.at(-1)![0]))).toMatchObject({
    v: 1, sourceState: 'degraded', totalReady: 0, openReady: 0, lanes: [], overDeep: [],
  });
  expect(err).toHaveBeenCalledWith('queue: unreadable (ready.tsv)');
});

it('keeps working when slots.json is absent or corrupt; basenames only', async () => {
  await writeFile(join(queueDir, 'ready.tsv'), ready('j-1', 'devin', 'example/side-repo'));
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  expect(await cmdFleetQueueShape(['--queue-dir', queueDir, '--json'])).toBe(0);
  const report = JSON.parse(String(log.mock.calls.at(-1)![0]));
  expect(report.lanes).toEqual([
    expect.objectContaining({ lane: 'devin', ready: 1, target: null, ratio: null, overDeep: false }),
  ]);
  await writeFile(join(queueDir, 'slots.json'), '{broken');
  expect(await cmdFleetQueueShape(['--queue-dir', queueDir, '--json'])).toBe(0);
  expect(String(log.mock.calls.at(-1)![0])).not.toContain(root);
  // A truncated ready.tsv still parses its good rows; nothing throws.
  await writeFile(join(queueDir, 'ready.tsv'), `READY\tj-1\tdevin\twork\texample/side-repo\n\x00garbage\n`);
  expect(await cmdFleetQueueShape(['--queue-dir', queueDir, '--json'])).toBe(0);
});

it('rejects bad arguments with exit 2 and answers --help', async () => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  expect(await cmdFleetQueueShape(['--help'])).toBe(0);
  expect(String(log.mock.calls[0]![0])).toContain('Usage: phm fleet queue-shape');
  for (const args of [
    ['--factor'], ['--factor', 'abc'], ['--factor', '0'], ['--factor', '-1'], ['--factor', '1', '--factor', '2'],
    ['--queue-dir', 'relative/path'], ['--queue-dir'], ['--bogus'], ['--json', '--json'],
  ]) expect(await cmdFleetQueueShape(args)).toBe(2);
  expect(err).toHaveBeenCalled();
  // No args reads the default queue under the runs root (absent here).
  vi.stubEnv('ASHLR_RUNS_DIR', join(root, 'empty-runs'));
  expect(await cmdFleetQueueShape([])).toBe(0);
  expect(log).toHaveBeenCalledWith('queue: missing (ready.tsv)');
});

it('reads <ASHLR_RUNS_DIR>/queue by default; --queue-dir still wins', async () => {
  const runsDir = join(root, 'runs');
  const envQueue = join(runsDir, 'queue');
  await mkdir(envQueue, { recursive: true });
  await writeFile(join(envQueue, 'ready.tsv'), ready('j-1', 'devin', 'example/side-repo'));
  await writeFile(join(envQueue, 'slots.json'), JSON.stringify({ devin: slot(2) }));
  vi.stubEnv('ASHLR_RUNS_DIR', runsDir);
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  expect(await cmdFleetQueueShape([])).toBe(0);
  const out = log.mock.calls.map(call => String(call[0]));
  expect(out).toContain('devin  ready 1 / target 2 (0.5x)  top: example/side-repo 100%');
  // An explicit --queue-dir overrides the env default.
  expect(await cmdFleetQueueShape(['--queue-dir', queueDir])).toBe(0);
  expect(log).toHaveBeenCalledWith('queue: missing (ready.tsv)');
  // A relative ASHLR_RUNS_DIR is not honored; the default runs root applies.
  vi.stubEnv('ASHLR_RUNS_DIR', 'relative/runs');
  log.mockClear();
  expect(await cmdFleetQueueShape([])).toBe(0);
  expect(log).toHaveBeenCalledWith('queue: missing (ready.tsv)');
});

it('counts lane-open ready rows as open supply, never a lane depth', async () => {
  await writeFile(join(queueDir, 'ready.tsv'), [
    'RQ-HINT-1\tphantom\tdevin\twork\tprompts/a.md',
    'RQ-OPEN-1\tphantom\t\twork\tprompts/b.md',
    'RQ-OPEN-2\tstack\tclaude\twork\tprompts/c.md\t{"preferred_lane":null}',
    'RQ-BAD-1\tphantom\tdevin\twork\tprompts/d.md\t{"preferred_lane":"CLAUDE!"}',
  ].join('\n'));
  await writeFile(join(queueDir, 'slots.json'), JSON.stringify({ devin: slot(2) }));
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  expect(await cmdFleetQueueShape(['--queue-dir', queueDir, '--json'])).toBe(0);
  const report = JSON.parse(String(log.mock.calls.at(-1)![0]));
  // The spec-null row is open even though its lane cell names claude; the
  // invalid spec row is dead work the market rejects — neither is supply.
  expect(report).toMatchObject({ v: 1, openReady: 2, totalReady: 3 });
  expect(report.openRepos).toEqual([
    { repo: 'phantom', ready: 1, share: 0.5 },
    { repo: 'stack', ready: 1, share: 0.5 },
  ]);
  expect(report.lanes).toEqual([
    expect.objectContaining({ lane: 'devin', ready: 1, target: 2, ratio: 0.5, overDeep: false }),
  ]);
  log.mockClear();
  expect(await cmdFleetQueueShape(['--queue-dir', queueDir])).toBe(0);
  const out = log.mock.calls.map(call => String(call[0]));
  expect(out.some(line => line.startsWith('devin  ready 1 / target 2 (0.5x)'))).toBe(true);
  expect(out).toContain('open  ready 2  lane-open, any capable lane may claim  top: phantom 50%, stack 50%');
});

it('resolves spec-less envelopes when router-queue.md outgrows the old read bound', async () => {
  await writeFile(join(queueDir, 'ready.tsv'), 'RQ-OPEN-DEEP\tphantom\tcodex\twork\tprompts/deep.md\n');
  const pad = `# ${'y'.repeat(1024)}\n`.repeat(4300);
  await writeFile(join(queueDir, 'router-queue.md'), pad +
    '- READY phantom RQ-OPEN-DEEP (preferred_lane=claude): hinted work\n');
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  expect(await cmdFleetQueueShape(['--queue-dir', queueDir, '--json'])).toBe(0);
  const report = JSON.parse(String(log.mock.calls.at(-1)![0]));
  expect(report.lanes).toEqual([
    expect.objectContaining({ lane: 'claude', ready: 1 }),
  ]);
});

it('never calls a queue holding only lane-open rows empty', async () => {
  await writeFile(join(queueDir, 'ready.tsv'), 'RQ-OPEN-1\tphantom\t\twork\tprompts/b.md\n');
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  expect(await cmdFleetQueueShape(['--queue-dir', queueDir])).toBe(0);
  const out = log.mock.calls.map(call => String(call[0]));
  expect(out).not.toContain('queue: empty (no lanes)');
  expect(out).toContain('open  ready 1  lane-open, any capable lane may claim  top: phantom 100%');
});

it('loads through the fleet subcommand registry', async () => {
  const mod = await FLEET_SUBCOMMAND_LOADERS['queue-shape']!();
  expect(typeof mod['cmdFleetQueueShape']).toBe('function');
  expect(mod['queueShape']).toBe(queueShape);
});

it('answers --json usage refusals with the report envelope on stdout [fleet-queue-shape-cli]', async () => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  // --json can sit after the flag that fails, so the envelope reads it off
  // raw argv — the same rule fleet supply's work mode follows. A usage
  // refusal is not queue evidence, so it answers with the envelope rather
  // than fabricating a degraded queue reading.
  for (const args of [['--json', '--factor', 'abc'], ['--factor', '0', '--json'], ['--json', '--bogus'], ['--json', '--json']]) {
    log.mockClear();
    expect(await cmdFleetQueueShape(args)).toBe(2);
    expect(JSON.parse(String(log.mock.calls[0]![0]))).toMatchObject({
      schema: 'fleet.queue-shape.v1', readOnly: true, error: expect.stringContaining('Usage: phm fleet queue-shape'),
    });
    expect(err).toHaveBeenCalled();
  }
  // Text mode keeps the refusal on stderr and prints nothing to stdout.
  log.mockClear();
  err.mockClear();
  expect(await cmdFleetQueueShape(['--bogus'])).toBe(2);
  expect(log).not.toHaveBeenCalled();
  expect(err).toHaveBeenCalled();
});
