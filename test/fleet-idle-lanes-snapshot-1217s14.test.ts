import { mkdtemp, mkdir, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { cmdFleetIdleLanes } from '../src/cli/fleet-idle-lanes.js';

const NOW = Date.parse('2026-12-17T12:00:00Z');
const ROOT = '/standby-snapshot-private';
const dirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

function statusDoc(lanes: unknown, tickMs = NOW, over: Record<string, unknown> = {}) {
  return JSON.stringify({
    schema: 'dispatchd.status.v1',
    last_tick: new Date(tickMs).toISOString(),
    ...over,
    lanes,
  });
}

const redLane = { running: 0, target: 2, queued: 3, held: false };

function readerFor(root: string, status: string, ledgers: { metrics?: string; queue?: string } = {}) {
  return vi.fn(async (path: string) => {
    if (path === join(root, 'queue', 'status.json')) return status;
    if (path === join(root, 'metrics', 'jobs.jsonl')) return ledgers.metrics ?? '';
    if (path === join(root, 'queue', 'jobs.jsonl')) return ledgers.queue ?? '';
    throw Object.assign(new Error(`unexpected read outside selected snapshot: ${path}`), { code: 'ENOENT' });
  });
}

function output() {
  return vi.spyOn(console, 'log').mockImplementation(() => undefined);
}

async function writeSnapshot(status: string, ledgers: { metrics?: string; queue?: string } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'idle-lanes-snapshot-'));
  dirs.push(root);
  await mkdir(join(root, 'queue'), { recursive: true });
  await mkdir(join(root, 'metrics'), { recursive: true });
  await writeFile(join(root, 'queue', 'status.json'), status);
  await writeFile(join(root, 'metrics', 'jobs.jsonl'), ledgers.metrics ?? '');
  await writeFile(join(root, 'queue', 'jobs.jsonl'), ledgers.queue ?? '');
  return root;
}

it('binds status and both job ledgers to the selected snapshot root', async () => {
  const eventAt = new Date(NOW - 60_000).toISOString();
  const metrics = `${JSON.stringify({ pool: 'devin', ts: eventAt, event: 'launch' })}\n`;
  const reader = readerFor(ROOT, statusDoc({ devin: redLane }), { metrics, queue: '' });
  const log = output();
  expect(await cmdFleetIdleLanes(['--runs-dir', ROOT, '--json'], reader, NOW)).toBe(1);
  expect(reader.mock.calls.map(call => call[0])).toEqual([
    join(ROOT, 'queue', 'status.json'),
    join(ROOT, 'metrics', 'jobs.jsonl'),
    join(ROOT, 'queue', 'jobs.jsonl'),
  ]);
  const body = JSON.parse(String(log.mock.calls[0]![0]));
  expect(body).toMatchObject({ schema: 'fleet.idle-lanes.v1', readOnly: true, source_mode: 'snapshot', statusFresh: true });
  expect(body.lanes[0]).toMatchObject({ lane: 'devin', status: 'red', lastEventAt: eventAt, quietMin: 1 });
  expect(JSON.stringify(body)).not.toContain(ROOT);
});

it('reads a temporary copied snapshot through the default bounded readers', async () => {
  const eventAt = new Date(Date.now() - 60_000).toISOString();
  const root = await writeSnapshot(statusDoc({ devin: redLane }, Date.now()), {
    metrics: `${JSON.stringify({ pool: 'devin', ts: eventAt, event: 'launch' })}\n`,
  });
  const log = output();
  expect(await cmdFleetIdleLanes(['--runs-dir', root, '--json'])).toBe(1);
  const body = JSON.parse(String(log.mock.calls[0]![0]));
  expect(body).toMatchObject({ source_mode: 'snapshot', readOnly: true, statusFresh: true });
  expect(body.lanes[0]).toMatchObject({ lane: 'devin', status: 'red', lastEventAt: eventAt });
  expect(JSON.stringify(body)).not.toContain(root);
});

it('exits 1 for a fresh snapshot with queued work and a free lane', async () => {
  const reader = readerFor(ROOT, statusDoc({ devin: redLane }));
  output();
  expect(await cmdFleetIdleLanes(['--runs-dir', ROOT, '--json'], reader, NOW)).toBe(1);
});

it('exits 0 for a fresh snapshot with no eligible lane', async () => {
  const reader = readerFor(ROOT, statusDoc({
    full: { running: 2, target: 2, queued: 3, held: false },
    empty: { running: 0, target: 2, queued: 0, held: false },
  }));
  output();
  expect(await cmdFleetIdleLanes(['--runs-dir', ROOT, '--json'], reader, NOW)).toBe(0);
});

it.each([
  ['stale', NOW - 120_001],
  ['future', NOW + 60_000],
])('exits 2 with structured JSON for a %s snapshot tick', async (_name, tickMs) => {
  const reader = readerFor(ROOT, statusDoc({ devin: redLane }, tickMs));
  const log = output();
  expect(await cmdFleetIdleLanes(['--runs-dir', ROOT, '--json'], reader, NOW)).toBe(2);
  const body = JSON.parse(String(log.mock.calls[0]![0]));
  expect(body).toMatchObject({
    schema: 'fleet.idle-lanes.v1', readOnly: true, source_mode: 'snapshot',
    statusFresh: false, statusAsOf: new Date(tickMs).toISOString(),
  });
  expect(body.lanes[0]).toMatchObject({ lane: 'devin', status: 'red' });
  expect(JSON.stringify(body)).not.toContain(ROOT);
});

it('keeps the embedded stale tick authoritative even when copying made the file mtime fresh', async () => {
  const staleTick = Date.now() - 10 * 60_000;
  const root = await writeSnapshot(statusDoc({ devin: redLane }, staleTick));
  const now = new Date();
  await utimes(join(root, 'queue', 'status.json'), now, now);
  const log = output();
  expect(await cmdFleetIdleLanes(['--runs-dir', root, '--json'])).toBe(2);
  const body = JSON.parse(String(log.mock.calls[0]![0]));
  expect(body.statusFresh).toBe(false);
  expect(body.statusAsOf).toBe(new Date(staleTick).toISOString());
});

it.each([
  ['missing', Object.assign(new Error(`ENOENT opening private root ${ROOT}`), { code: 'ENOENT' }), 'is missing'],
  ['unreadable', new Error(`raw private read failure for ${ROOT}`), 'exists but cannot be read'],
])('exits 2 with a classified, private-root-free JSON error for %s status', async (_name, error, text) => {
  const reader = vi.fn(async () => { throw error; });
  const log = output();
  expect(await cmdFleetIdleLanes(['--runs-dir', ROOT, '--json'], reader, NOW)).toBe(2);
  const body = JSON.parse(String(log.mock.calls[0]![0]));
  expect(body).toMatchObject({ schema: 'fleet.idle-lanes.v1', readOnly: true, source_mode: 'snapshot' });
  expect(body.error).toContain('selected snapshot');
  expect(body.error).toContain(text);
  expect(JSON.stringify(body)).not.toContain(ROOT);
  expect(JSON.stringify(body)).not.toContain('raw private read failure');
  expect(await cmdFleetIdleLanes(['--runs-dir', ROOT], reader, NOW)).toBe(2);
  const textError = String(log.mock.lastCall![0]);
  expect(textError).toContain('selected snapshot');
  expect(textError).not.toContain(ROOT);
  expect(textError).not.toContain('raw private read failure');
});

it('exits 2 with a private-root-free JSON error for a damaged snapshot status', async () => {
  const reader = readerFor(ROOT, 'not json');
  const log = output();
  expect(await cmdFleetIdleLanes(['--runs-dir', ROOT, '--json'], reader, NOW)).toBe(2);
  const body = JSON.parse(String(log.mock.calls[0]![0]));
  expect(body).toMatchObject({ schema: 'fleet.idle-lanes.v1', readOnly: true, source_mode: 'snapshot' });
  expect(body.error).toContain('not a valid dispatchd status document');
  expect(JSON.stringify(body)).not.toContain(ROOT);
});

it('does not fall back to ASHLR_RUNS_DIR or the host root when the selected snapshot is missing', async () => {
  const hostRoot = '/host-live-root';
  const saved = process.env.ASHLR_RUNS_DIR;
  process.env.ASHLR_RUNS_DIR = hostRoot;
  try {
    const reader = vi.fn(async (path: string) => {
      if (path.startsWith(hostRoot)) return statusDoc({ devin: redLane });
      throw Object.assign(new Error('missing selected snapshot'), { code: 'ENOENT' });
    });
    const log = output();
    expect(await cmdFleetIdleLanes(['--runs-dir', ROOT, '--json'], reader, NOW)).toBe(2);
    expect(reader).toHaveBeenCalledTimes(1);
    expect(reader.mock.calls[0]![0]).toBe(join(ROOT, 'queue', 'status.json'));
    expect(reader.mock.calls.some(call => String(call[0]).startsWith(hostRoot))).toBe(false);
    expect(JSON.parse(String(log.mock.calls[0]![0]))).toMatchObject({ source_mode: 'snapshot', readOnly: true });
  } finally {
    if (saved === undefined) delete process.env.ASHLR_RUNS_DIR;
    else process.env.ASHLR_RUNS_DIR = saved;
  }
});

it('labels text output as snapshot evidence without printing the private root', async () => {
  const reader = readerFor(ROOT, statusDoc({}));
  const log = output();
  expect(await cmdFleetIdleLanes(['--runs-dir', ROOT], reader, NOW)).toBe(0);
  const text = String(log.mock.calls[0]![0]);
  expect(text).toContain('Snapshot evidence');
  expect(text).toContain('not live fleet state');
  expect(text).not.toContain(ROOT);
});

it.each([
  ['relative path', ['--runs-dir', 'relative/snapshot']],
  ['dot-codex segment', ['--runs-dir', '/tmp/.codex/snapshot']],
  ['dot-codex-family segment', ['--runs-dir', '/tmp/.codex-alt/snapshot']],
  ['control character', ['--runs-dir', '/tmp/snap\nshot']],
  ['missing root value', ['--runs-dir']],
  ['duplicate root', ['--runs-dir', ROOT, '--runs-dir', ROOT]],
  ['inline root form', [`--runs-dir=${ROOT}`]],
  ['root value consumed as help', ['--runs-dir', '--help']],
  ['help mixed with an invalid flag', ['--help', '--bogus']],
])('rejects %s before any snapshot read', async (_name, args) => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const reader = vi.fn(async () => '');
  expect(await cmdFleetIdleLanes(args, reader, NOW)).toBe(2);
  expect(reader).not.toHaveBeenCalled();
});

it('labels an explicit-root usage refusal as snapshot JSON without echoing the root', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const reader = vi.fn(async () => '');
  const log = output();
  expect(await cmdFleetIdleLanes(['--runs-dir', ROOT, '--json', '--json'], reader, NOW)).toBe(2);
  const body = JSON.parse(String(log.mock.calls[0]![0]));
  expect(body).toMatchObject({ schema: 'fleet.idle-lanes.v1', readOnly: true, source_mode: 'snapshot' });
  expect(JSON.stringify(body)).not.toContain(ROOT);
  expect(reader).not.toHaveBeenCalled();
});

it('preserves the default live-root envelope when --runs-dir is absent', async () => {
  const reader = readerFor('/env-root', statusDoc({ devin: redLane }));
  const saved = process.env.ASHLR_RUNS_DIR;
  process.env.ASHLR_RUNS_DIR = '/env-root';
  try {
    const log = output();
    expect(await cmdFleetIdleLanes(['--json'], reader, NOW)).toBe(1);
    const body = JSON.parse(String(log.mock.calls[0]![0]));
    expect(body.readOnly).toBe(true);
    expect('source_mode' in body).toBe(false);
  } finally {
    if (saved === undefined) delete process.env.ASHLR_RUNS_DIR;
    else process.env.ASHLR_RUNS_DIR = saved;
  }
});
