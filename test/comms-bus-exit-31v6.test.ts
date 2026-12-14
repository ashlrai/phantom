import { afterEach, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { cmdCommsBus } from '../src/cli/comms-bus.js';
import { busStatusExitCode } from '../src/cli/comms-bus-exit.js';

vi.mock('../src/core/config.js', () => ({ loadConfig: vi.fn(() => { throw Error('must not load'); }) }));
vi.mock('../src/core/comms/dispatch.js', () => ({ runCommsCycle: vi.fn(() => { throw Error('must not deliver'); }) }));

const roots: string[] = [];
afterEach(() => { vi.restoreAllMocks(); roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true })); });

it('busStatusExitCode: success statuses -> 0', () => {
  expect(busStatusExitCode('ok')).toBe(0);
  expect(busStatusExitCode('posted')).toBe(0);
  expect(busStatusExitCode('duplicate')).toBe(0);
});
it('busStatusExitCode: invalid -> 2', () => {
  expect(busStatusExitCode('invalid')).toBe(2);
});
it('busStatusExitCode: store/server failures -> 1', () => {
  expect(busStatusExitCode('unavailable')).toBe(1);
  expect(busStatusExitCode('retryable')).toBe(1);
  expect(busStatusExitCode('full')).toBe(1);
  expect(busStatusExitCode('conflict')).toBe(1);
});
it('busStatusExitCode: unknown -> 1', () => {
  expect(busStatusExitCode('phantom')).toBe(1);
  expect(busStatusExitCode('')).toBe(1);
  expect(busStatusExitCode(null as unknown as string)).toBe(1);
});
it('cmdCommsBus: malformed options returns 2', async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  expect(await cmdCommsBus(['garbage'])).toBe(2);
  expect(await cmdCommsBus(['post', '--oops'])).toBe(2);
  expect(await cmdCommsBus(['read', '--limit', '0'])).toBe(2);
  expect(await cmdCommsBus(['read', '--after', '1e3'])).toBe(2);
}, 60_000);
it('cmdCommsBus: invalid envelope file returns 2', async () => {
  const root = mkdtempSync(join(tmpdir(), 'comms-bus-exit-')); roots.push(root);
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const file = join(root, 'bad.json');
  writeFileSync(file, 'not json at all', { mode: 0o600 });
  expect(await cmdCommsBus(['post', '--file', file], { root })).toBe(2);
  expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toEqual({ status: 'invalid' });
}, 60_000);
it('cmdCommsBus: out-of-range cursor (invalid status) returns 2', async () => {
  const root = mkdtempSync(join(tmpdir(), 'comms-bus-exit-')); roots.push(root);
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const options = { root, now: () => 100 };
  expect(await cmdCommsBus(['read', '--after', '1'], options)).toBe(2);
  expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toEqual({ status: 'invalid' });
}, 60_000);
it('cmdCommsBus: successful post/read round-trip returns 0', async () => {
  const root = mkdtempSync(join(tmpdir(), 'comms-bus-exit-')); roots.push(root);
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const file = join(root, 'env.json');
  writeFileSync(file, JSON.stringify({ id: 'x1', from: 'a', to: 'b', priority: 'P1', ttl: 99999, body: 'hi' }), { mode: 0o600 });
  const options = { root, now: () => 100 };
  expect(await cmdCommsBus(['post', '--file', file], options)).toBe(0);
  expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toHaveProperty('status', 'posted');
  expect(await cmdCommsBus(['read'], options)).toBe(0);
  expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toHaveProperty('status', 'ok');
}, 60_000);
it('cmdCommsBus status: a damaged retained row reports available with skipped, not unavailable', async () => {
  const root = mkdtempSync(join(tmpdir(), 'comms-bus-exit-')); roots.push(root);
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const options = { root, now: () => 100 };
  // Seed a real store through the post path so the snapshot keeps its exact
  // private directory/file contract, then splice one row whose envelope can
  // never validate — the same damage a torn append leaves behind.
  const file = join(root, 'env.json');
  writeFileSync(file, JSON.stringify({ id: 'ok-1', from: 'a', to: 'b', priority: 'P1', ttl: 99999, body: 'hi' }), { mode: 0o600 });
  expect(await cmdCommsBus(['post', '--file', file], options)).toBe(0);
  const store = join(root, 'bus-inbox', 'messages.json');
  const snapshot = JSON.parse(readFileSync(store, 'utf8')) as { highWater: number; rows: unknown[] };
  snapshot.rows.push({ cursor: snapshot.highWater + 1, receivedAt: 101, envelope: { id: 'corrupt' } });
  snapshot.highWater += 1;
  writeFileSync(store, JSON.stringify(snapshot), { mode: 0o600 });
  // The read-only status view tolerates the bad row exactly like `agents bus
  // status`'s store section: source stays 'available', the damage is the
  // skipped count — never the whole store reported 'unavailable'.
  expect(await cmdCommsBus(['status'], options)).toBe(0);
  const report = JSON.parse(String(log.mock.calls.at(-1)?.[0])) as { source: string; skipped: number | null };
  expect(report.source).toBe('available');
  expect(report.skipped).toBe(1);
}, 60_000);
