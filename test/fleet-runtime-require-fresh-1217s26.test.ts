import { mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cmdFleetRuntime, type FleetRuntimeDeps } from '../src/cli/fleet-runtime.js';
import { readClaimExecution } from '../src/core/fleet/claim-execution-evidence.js';
import type { FleetBoard } from '../src/core/fleet/coordination.js';
import { STALE_AFTER_SECONDS } from '../src/core/fleet/runtime-identity.js';

const now = Date.parse('2026-11-13T14:00:00.000Z');
const board: FleetBoard = { schema: 'fleet.coordination.v1', state: 'known', messages: [], proposals: [], expiredClaims: 0, claims: [] };
let home: string;
let file: string;
let deps: FleetRuntimeDeps;
let log: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'runtime-fresh-'));
  const root = join(home, 'state');
  mkdirSync(root);
  file = join(root, 'state.json');
  writeFileSync(file, '{}');
  utimesSync(file, now / 1000, now / 1000);
  deps = {
    now: () => now, home: () => home, stateRoot: () => root, host: () => 'fake-host',
    platform: () => 'fakeos', arch: () => 'fakearch', pid: () => 1, uptime: () => 10,
    installedVersion: () => '1.0.0', sourceVersion: () => '1.0.0', tailnet: () => 'fake-net', board: () => board,
    execution: () => readClaimExecution({ board: () => board, now: () => now, workers: async () => ({
      v: 1, generatedAt: new Date(now).toISOString(), sourceState: 'healthy', workers: [], leaders: [], orchestratorAgents: 0,
    }) }),
  };
  log = vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { vi.restoreAllMocks(); rmSync(home, { recursive: true, force: true }); });

function age(seconds: number) { utimesSync(file, (now - seconds * 1000) / 1000, (now - seconds * 1000) / 1000); }
function output() { return String(log.mock.calls.at(-1)?.[0]); }

describe('fleet runtime --require-fresh', () => {
  it.each([0, STALE_AFTER_SECONDS])('accepts known evidence at age %s', async seconds => {
    age(seconds);
    expect(await cmdFleetRuntime(['--require-fresh', '--json'], deps)).toBe(0);
    expect(JSON.parse(output()).lastFleetStateRead.ageSeconds).toBe(seconds);
  });
  it.each([STALE_AFTER_SECONDS + 1, STALE_AFTER_SECONDS + 0.5, -1])('rejects stale or future age %s while retaining the report', async seconds => {
    age(seconds);
    expect(await cmdFleetRuntime(['--require-fresh', '--json'], deps)).toBe(1);
    expect(JSON.parse(output())).toHaveProperty('lastFleetStateRead');
    expect(output()).not.toContain(home);
  });
  it('rejects missing state and preserves legacy output and exit', async () => {
    rmSync(file);
    expect(await cmdFleetRuntime(['--json'], deps)).toBe(0);
    const legacy = output();
    expect(await cmdFleetRuntime(['--json', '--require-fresh'], deps)).toBe(1);
    expect(output()).toBe(legacy);
    expect(JSON.parse(output()).lastFleetStateRead.ageSeconds).toBe('UNKNOWN');
    expect(await cmdFleetRuntime(['--require-fresh'], deps)).toBe(1);
    expect(output()).toContain('age: UNKNOWN');
  });
  it('rejects unknown coordination and execution without exposing exceptions', async () => {
    deps.board = () => { throw new Error(`private ${home}`); };
    expect(await cmdFleetRuntime(['--require-fresh', '--json'], deps)).toBe(1);
    expect(JSON.parse(output()).coordination.state).toBe('UNKNOWN');
    deps.board = () => board;
    deps.execution = async () => { throw new Error(`private ${home}`); };
    expect(await cmdFleetRuntime(['--require-fresh', '--json'], deps)).toBe(1);
    expect(JSON.parse(output()).execution.state).toBe('UNKNOWN');
    expect(output()).not.toContain(home);
    expect(output()).not.toContain('private');
  });
  it('handles help and invalid arguments before reading', async () => {
    const read = vi.fn(() => { throw new Error('unexpected'); });
    deps.now = read;
    expect(await cmdFleetRuntime(['--help'], deps)).toBe(0);
    expect(output()).toContain('--require-fresh');
    expect(await cmdFleetRuntime(['--help', '--bad'], deps)).toBe(2);
    expect(await cmdFleetRuntime(['--require-fresh', 'value'], deps)).toBe(2);
    expect(read).not.toHaveBeenCalled();
  });
});
