import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cmdDesktop } from '../src/cli/desktop.js';
import * as status from '../src/core/desktop/native-update-status.js';
import * as releaseTrain from '../src/core/release/train.js';
import { createFleetServer } from '../src/mcp/fleet-server.js';

let home: string;
let file: string;
const native = { schema: 'desktop.native-update-status.v1', phase: 'waiting-for-idle',
  reason: 'stop-required', version: '3.30.76', enabled: true };
beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'native-update-status-')));
  const dir = join(home, '.ashlr/updates');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  file = join(dir, 'native-status.json');
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(home, { recursive: true, force: true });
});

it('reports absent, stale, and unsafe observations without inferring a native reason', () => {
  expect(status.readNativeUpdateStatus(home)).toMatchObject({ phase: null, reason: 'native-status-unavailable' });
  writeFileSync(file, JSON.stringify(native), { mode: 0o600 });
  const old = new Date(Date.now() - 21 * 60_000);
  utimesSync(file, old, old);
  expect(status.readNativeUpdateStatus(home)).toMatchObject({ phase: null, reason: 'native-status-stale' });
  writeFileSync(file, JSON.stringify({ ...native, reason: 'fabricated-reason' }));
  expect(status.readNativeUpdateStatus(home)).toMatchObject({ phase: null, reason: 'native-status-invalid' });
  rmSync(file);
  const alternate = join(home, 'alternate');
  writeFileSync(alternate, JSON.stringify(native), { mode: 0o600 });
  symlinkSync(alternate, file);
  expect(status.readNativeUpdateStatus(home)).toMatchObject({ phase: null, reason: 'native-status-invalid' });
});

it('offers the same native phase, fixed reason and remedy in CLI and MCP', async () => {
  writeFileSync(file, JSON.stringify({ ...native, unexpected: '/not-for-agents' }), { mode: 0o600 });
  const observed = status.readNativeUpdateStatus(home);
  expect(observed).toMatchObject({ source: 'last-native-observation', phase: 'waiting-for-idle',
    reason: 'stop-required', version: '3.30.76', remedy: expect.stringContaining('phm authority stop') });
  expect(JSON.stringify(observed)).not.toContain('/not-for-agents');
  vi.spyOn(status, 'readNativeUpdateStatus').mockReturnValue(observed);
  vi.spyOn(releaseTrain, 'readHostedReleaseTrainPause').mockReturnValue('paused');
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  expect(await cmdDesktop(['update', 'status', '--json'])).toBe(0);
  const { candidate, drain, grant, leases, approvalOffer, recovery, hostedReleaseTrain, ...nativeStatus } = JSON.parse(String(log.mock.calls[0]![0]));
  expect(nativeStatus).toEqual(observed);
  expect(candidate).toEqual({ available: true, signed: true, version: '3.30.76', source: 'native-receipt' });
  expect(drain).toMatchObject({ automaticDrain: false, reason: 'drain-interlock-unsupported' });
  expect(grant).toMatchObject({ state: expect.any(String), active: expect.any(Boolean), reason: expect.any(String) });
  expect(leases).toMatchObject({ active: expect.any(Number), unknown: expect.any(Number), keepAppRunning: expect.any(Boolean) });
  expect(approvalOffer).toMatchObject({ available: false, missingPreconditions: expect.arrayContaining(['drain-interlock-unsupported']) });
  expect(recovery).toMatchObject({ stopClearsGrantHold: false, steps: expect.any(Array) });
  expect(hostedReleaseTrain).toBe('paused');
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = createFleetServer({ status: async () => ({}), loop: async () => ({}) });
  const client = new Client({ name: 'desktop-update-test', version: '1.0.0' });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    const result = await client.callTool({ name: 'fleet_desktop_update_status' });
    const content = result.content as Array<{ text: string }>;
    expect(JSON.parse(content[0]!.text)).toEqual(observed);
    await expect(client.callTool({ name: 'fleet_desktop_update_status', arguments: { root: home } })).rejects.toThrow('Invalid desktop update status arguments.');
  } finally { await client.close(); }
});

it('distinguishes missing native receipt, unsupported drain interlock, missing/unreadable grants, and active leases in buildDesktopUpdateStatus', () => {
  const missingGrantStatus = status.buildDesktopUpdateStatus({
    home,
    platform: 'darwin',
    readNative: () => status.readNativeUpdateStatus(home),
    readGrant: () => ({ state: 'missing', active: false, reason: 'No standing grant is installed on this host.' }),
    readLeases: () => ({ active: 2, unknown: 0 }),
    readInterlock: () => false,
    readHostCensus: () => ({ state: 'unsupported', activeJobs: 0, unknown: 1 }),
    readHostedPause: () => 'running',
  });
  expect(missingGrantStatus).toMatchObject({
    source: 'unavailable',
    reason: 'native-status-unavailable',
    candidate: { available: false, signed: null, version: null, source: 'unavailable' },
    drain: {
      automaticDrain: false,
      reason: 'drain-interlock-unsupported',
      localInterlock: 'clear',
      hostCensus: { state: 'unsupported', activeJobs: 0, unknown: 1 },
    },
    grant: { state: 'missing', active: false },
    leases: { active: 2, unknown: 0, keepAppRunning: true },
    approvalOffer: {
      available: false,
      missingPreconditions: ['drain-interlock-unsupported', 'native-receipt-unavailable', 'grant-missing'],
    },
    recovery: { stopClearsGrantHold: false },
  });
  expect(missingGrantStatus.drain.remedy).toContain('Stop alone does not clear a grant hold');
  expect(missingGrantStatus.recovery.steps.join(' ')).toMatch(/drain-interlock-unsupported.*Stop alone does not resolve.*Keep Phantom running.*--owner-confirm/);

  writeFileSync(file, JSON.stringify({ ...native, phase: 'adoption-held', reason: 'drain-interlock-unsupported', version: '4.0.0' }), { mode: 0o600 });
  const unreadableGrantStatus = status.buildDesktopUpdateStatus({
    home,
    platform: 'darwin',
    readNative: () => status.readNativeUpdateStatus(home),
    readGrant: () => ({ state: 'unreadable', active: false, reason: 'The installed standing grant is unreadable or invalid.' }),
    readLeases: () => ({ active: 0, unknown: 1 }),
    readInterlock: () => false,
    readHostCensus: () => ({ state: 'unsupported', activeJobs: 0, unknown: 1 }),
    readHostedPause: () => 'running',
  });
  expect(unreadableGrantStatus).toMatchObject({
    source: 'last-native-observation',
    phase: 'adoption-held',
    reason: 'drain-interlock-unsupported',
    candidate: { available: true, signed: true, version: '4.0.0', source: 'native-receipt' },
    grant: { state: 'unreadable', active: false },
    leases: { active: 0, unknown: 1, keepAppRunning: true },
    approvalOffer: {
      available: false,
      missingPreconditions: ['drain-interlock-unsupported', 'grant-unreadable'],
    },
    recovery: { stopClearsGrantHold: false },
  });
  expect(unreadableGrantStatus.remedy).toContain('Stop alone does not clear a grant hold');
  expect(unreadableGrantStatus.recovery.steps.join(' ')).toMatch(/4\.0\.0.*unreadable or invalid.*phm authority grant/);
  expect(unreadableGrantStatus.recovery.steps.join(' ')).not.toContain('--owner-confirm');
});
