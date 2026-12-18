import { mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFleetBoard } from '../src/core/fleet/coordination.js';
import type { FleetRuntimeDeps, RuntimeSnapshot } from '../src/core/fleet/runtime-snapshot.js';
import { FLEET_RUNTIME_READ_DEADLINE_MS, readFleetRuntime, type FleetRuntimeReadSeam } from '../src/mcp/fleet-runtime.js';
import { createFleetServer } from '../src/mcp/fleet-server.js';

const NOW = Date.parse('2026-11-13T14:00:00.000Z'), DEADLINE_MS = 50;
const DEADLINE_REASON = 'fleet runtime: read deadline exceeded', FAILED_REASON = 'fleet runtime: reader failed';
let home = '', deps!: FleetRuntimeDeps;
const clients: Client[] = [];
const SNAPSHOT: RuntimeSnapshot = { host: 'fake-injected', tailnetName: 'fake-tailnet', installedVersion: '1.2.3',
  pid: 321, uptimeSeconds: 45, platform: 'fakeos', arch: 'fakearch', stateRoot: '~/fake-state',
  lastFleetStateRead: { mtime: 'UNKNOWN', ageSeconds: 'UNKNOWN' },
  coordination: { state: 'known', activeClaims: 1, newestReturnAgeSeconds: 'UNKNOWN' }, asOf: new Date(NOW).toISOString(), reasons: [] };

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'fleet-runtime-mcp-deadline-1218s1-')); vi.stubEnv('HOME', home);
  const root = join(home, '.ashlr-runs'); mkdirSync(join(root, 'queue'), { recursive: true });
  const state = join(root, 'queue/status.json'); writeFileSync(state, '{}');
  utimesSync(state, (NOW - 30_000) / 1000, (NOW - 30_000) / 1000);
  const ledger = join(home, 'coordination.jsonl');
  const claim = { id: 'fake-claim', repo: 'fake/repo', task: 'fake private task text', agent: 'fake-agent', claimedAt: NOW - 60_000,
    expiresAt: NOW + 60_000, leaseHash: 'a'.repeat(64) };
  writeFileSync(ledger, JSON.stringify({ version: 1, kind: 'claim', at: claim.claimedAt, claim }) + '\n', { mode: 0o600 });
  deps = { now: () => NOW, home: () => home, stateRoot: () => root, host: () => 'fake-host', platform: () => 'fakeos', arch: () => 'fakearch',
    pid: () => 123, uptime: () => 120.5, installedVersion: () => '1.2.3', sourceVersion: () => '1.2.3', tailnet: () => 'fake-tailnet',
    board: options => readFleetBoard({ ...options, path: ledger }) };
});
afterEach(async () => {
  await Promise.all(clients.splice(0).map(client => client.close())); vi.restoreAllMocks(); vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});
async function connect(seam: () => FleetRuntimeReadSeam = () => ({})) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = createFleetServer({ status: async () => ({}), loop: async () => ({}), runtime: () => readFleetRuntime(deps, seam()) });
  const client = new Client({ name: 'fake-agent', version: '1.2.3' }); clients.push(client);
  await server.connect(serverTransport); await client.connect(clientTransport);
  return client;
}
async function call(client: Client) {
  const result = await client.callTool({ name: 'fleet_runtime', arguments: {} });
  expect(result.isError).toBeFalsy();
  const text = (result.content as Array<{ text: string }>)[0]!.text;
  expect(text).not.toContain(home); expect(text).not.toContain('fake private task text');
  return { text, payload: JSON.parse(text) as any };
}
async function noUnhandledRejection(fn: () => void) {
  const seen: unknown[] = []; const on = (e: unknown) => { seen.push(e); };
  process.on('unhandledRejection', on);
  try { fn(); await new Promise<void>(r => setTimeout(r, 25)); expect(seen).toEqual([]); } finally { process.off('unhandledRejection', on); }
}

describe('fleet_runtime MCP read deadline', () => {
  it('serves the real snapshot unchanged through the bounded read', async () => {
    const { payload } = await call(await connect());
    const { schemaVersion, authority, note, ...snapshot } = payload;
    expect(schemaVersion).toBe(1); expect(authority).toBe('none');
    expect(note).toContain('no dispatch, claim or merge authority');
    expect(snapshot).toMatchObject({ host: 'fake-host', tailnetName: 'fake-tailnet', installedVersion: '1.2.3',
      lastFleetStateRead: { mtime: '2026-11-13T13:59:30.000Z', ageSeconds: 30 }, coordination: { state: 'known', activeClaims: 1 },
      asOf: '2026-11-13T14:00:00.000Z', reasons: [] });
  });

  it('returns a bounded UNKNOWN receipt when the snapshot read stalls', async () => {
    const read = vi.fn(() => new Promise<RuntimeSnapshot>(() => {}));
    const started = Date.now();
    const { text, payload } = await call(await connect(() => ({ read, deadlineMs: DEADLINE_MS })));
    expect(Date.now() - started).toBeLessThan(FLEET_RUNTIME_READ_DEADLINE_MS);
    expect(read).toHaveBeenCalledTimes(1); expect(read).toHaveBeenCalledWith(deps);
    expect(payload).toMatchObject({ schemaVersion: 1, authority: 'none', host: 'UNKNOWN', tailnetName: 'UNKNOWN',
      installedVersion: 'UNKNOWN', sourceVersion: 'UNKNOWN', pid: 'UNKNOWN', uptimeSeconds: 'UNKNOWN', platform: 'UNKNOWN',
      arch: 'UNKNOWN', stateRoot: 'UNKNOWN', asOf: 'UNKNOWN',
      lastFleetStateRead: { mtime: 'UNKNOWN', ageSeconds: 'UNKNOWN' },
      coordination: { state: 'UNKNOWN', activeClaims: 'UNKNOWN', newestReturnAgeSeconds: 'UNKNOWN' },
      execution: { state: 'UNKNOWN', running: 0, claimedNoWorker: 0, unknown: 0 } });
    expect(payload.reasons).toEqual([DEADLINE_REASON]); expect(payload.execution.reason).toBe(DEADLINE_REASON);
    expect(payload.note).toContain('no dispatch, claim or merge authority');
    for (const leaked of ['fake-host', 'fake-tailnet', home]) expect(text).not.toContain(leaked);
  });

  it('returns UNKNOWN without raw error text when the snapshot read rejects', async () => {
    const read = vi.fn(() => Promise.reject(new Error(`private failure ${home} SECRET=value`)));
    const { text, payload } = await call(await connect(() => ({ read })));
    expect(read).toHaveBeenCalledTimes(1);
    expect(payload).toMatchObject({ schemaVersion: 1, authority: 'none', host: 'UNKNOWN', asOf: 'UNKNOWN',
      coordination: { state: 'UNKNOWN' }, execution: { state: 'UNKNOWN' } });
    expect(payload.reasons).toEqual([FAILED_REASON]);
    for (const leaked of ['private failure', 'SECRET=value', home]) expect(text).not.toContain(leaked);
  });

  it('handles a late reader settle with no second response, unhandled rejection or raw text, then recovers', async () => {
    let settle!: (s: RuntimeSnapshot) => void, fail!: (e: Error) => void;
    const lateOk = new Promise<RuntimeSnapshot>(r => { settle = r; });
    const lateBad = new Promise<RuntimeSnapshot>((_r, reject) => { fail = reject; });
    const reads = [vi.fn(() => lateOk), vi.fn(() => lateBad)];
    let seam: FleetRuntimeReadSeam = { read: reads[0], deadlineMs: DEADLINE_MS };
    const client = await connect(() => seam);
    expect((await call(client)).payload.reasons).toEqual([DEADLINE_REASON]);
    await noUnhandledRejection(() => settle(SNAPSHOT)); // Late success after the deadline: consumed.
    seam = { read: reads[1], deadlineMs: DEADLINE_MS };
    const second = await call(client);
    expect(second.payload.reasons).toEqual([DEADLINE_REASON]);
    await noUnhandledRejection(() => fail(new Error('late private failure'))); // Late rejection: consumed.
    expect(second.text).not.toContain('late private failure');
    seam = {};
    expect((await call(client)).payload).toMatchObject({ host: 'fake-host', authority: 'none', reasons: [] });
  });

  it.each([{ root: '/tmp' }, { path: 'x' }, { cwd: '.' }, { limit: 1 }])('refuses %j before any read', async args => {
    const read = vi.fn(() => new Promise<RuntimeSnapshot>(() => {}));
    const client = await connect(() => ({ read }));
    await expect(client.callTool({ name: 'fleet_runtime', arguments: args })).rejects.toThrow(/Invalid fleet tool arguments/);
    expect(read).not.toHaveBeenCalled();
  });
});
