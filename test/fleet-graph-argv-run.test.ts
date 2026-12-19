import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtempSync, writeFileSync, existsSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { graphArgvRun, readGraphManifest } from '../src/core/fleet/graph-argv-run.js';

let dir: string;
let marker: string;
const argv = (code: string): string[] => [process.execPath, '-e', code];
const touch = (): string[] => argv(`require('node:fs').writeFileSync(${JSON.stringify(marker)},'ok')`);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'graph-run-'));
  marker = join(dir, 'marker');
  vi.stubEnv('ASHLR_RUNS_DIR', dir);
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

async function run(tasks: unknown[], apply = true, timeout = 15_000) {
  const file = join(dir, 'graph.json');
  writeFileSync(file, JSON.stringify({ version: 1, tasks }));
  return graphArgvRun(file, apply, timeout);
}

it('success unlocks B', async () => {
  const r = await run([{ id: 'A', argv: argv('process.exit(0)') }, { id: 'B', dependsOn: ['A'], argv: touch() }]);
  expect(r.nodes.map(n => n.status)).toEqual(['success', 'success']);
  expect(existsSync(marker)).toBe(true);
});

it('failure blocks descendants while independent work runs', async () => {
  const r = await run([{ id: 'A', argv: argv('process.exit(7)') }, { id: 'B', dependsOn: ['A'], argv: touch() }, { id: 'C', argv: argv('') }]);
  expect(r.nodes.find(n => n.id === 'B')?.status).toBe('blocked');
  expect(r.nodes.find(n => n.id === 'C')?.status).toBe('success');
  expect(r.nodes[0].exitCode).toBe(7);
});

it('preview and invalid late nodes launch nothing', async () => {
  expect((await run([{ id: 'A', argv: touch() }], false)).status).toBe('preview');
  expect((await run([{ id: 'A', argv: touch() }, { id: 'B', argv: [] }])).status).toBe('invalid');
  expect(existsSync(marker)).toBe(false);
});

it('refuses ORCH_OFF', async () => {
  writeFileSync(join(dir, 'ORCH_OFF'), '');
  expect((await run([{ id: 'A', argv: touch() }])).nodes[0].status).toBe('refused');
  expect(existsSync(marker)).toBe(false);
});

it('times out and reaps a child', async () => {
  expect((await run([{ id: 'A', argv: argv('setInterval(()=>{},1000)') }], true, 250)).nodes[0].status).toBe('timeout');
});

it('cancellation prevents subsequent starts and removes listeners', async () => {
  const before = process.listenerCount('SIGINT');
  const ready = join(dir, 'child-ready');
  const running = run([
    { id: 'A', argv: argv(`require('node:fs').writeFileSync(${JSON.stringify(ready)},'ok');setInterval(()=>{},1000)`) },
    { id: 'B', dependsOn: ['A'], argv: touch() },
  ], true, 15_000);
  try {
    await vi.waitFor(() => expect(existsSync(ready)).toBe(true), { timeout: 10_000, interval: 10 });
  } finally {
    process.emit('SIGINT');
  }
  const r = await running;
  expect(r.nodes.map(n => n.status)).toEqual(['cancelled', 'cancelled']);
  expect(process.listenerCount('SIGINT')).toBe(before);
  expect(existsSync(marker)).toBe(false);
});

it('readGraphManifest returns a stable manifest and refuses links and oversized files', () => {
  const file = join(dir, 'graph.json');
  writeFileSync(file, '{"nodes":[]}');
  expect(readGraphManifest(file)).toBe('{"nodes":[]}');
  const link = join(dir, 'link.json');
  symlinkSync(file, link);
  expect(() => readGraphManifest(link)).toThrow('unsafe file');
  const big = join(dir, 'big.json');
  writeFileSync(big, 'x'.repeat(262145));
  expect(() => readGraphManifest(big)).toThrow('unsafe file');
  expect(() => readGraphManifest(join(dir, 'absent.json'))).toThrow('unsafe file');
});
