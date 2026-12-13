import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cmdFleetClaimExecution } from '../src/cli/fleet-claim-execution.js';
import { FLEET_SUBCOMMAND_LOADERS } from '../src/cli/fleet-subcommand-registry.js';
import { readFleetBoard } from '../src/core/fleet/coordination.js';
import type { LiveWorkersSnapshot } from '../src/core/fleet/runs-live-workers.js';

const NOW = Date.parse('2026-11-13T14:00:00.000Z');
let home: string;
let ledger: string;
let output: string[];
let errors: string[];

function claim(id: string, agent: string, task: string, claimedAgoMs: number, ttlMs: number) {
  return {
    id, repo: 'fake/repo', task, agent,
    claimedAt: NOW - claimedAgoMs, expiresAt: NOW - claimedAgoMs + ttlMs,
    leaseHash: 'a'.repeat(64),
  };
}

function workersSnapshot(generatedAtMs: number, workers: LiveWorkersSnapshot['workers']): LiveWorkersSnapshot {
  return {
    v: 1, generatedAt: new Date(generatedAtMs).toISOString(), sourceState: 'healthy',
    workers, leaders: [], orchestratorAgents: 0,
  };
}

function deps(workers: LiveWorkersSnapshot | null) {
  return {
    now: () => NOW,
    board: (options?: { now?: number }) => readFleetBoard({ ...options, path: ledger }),
    workers: async () => workers ?? workersSnapshot(NOW, []),
  };
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'fleet-claim-execution-'));
  ledger = join(home, 'coordination.jsonl');
  writeFileSync(ledger, [
    { version: 1, kind: 'claim', at: NOW - 60_000, claim: claim('claim-running', 'agent-a', 'work on RQ-TEST-1', 60_000, 300_000) },
    { version: 1, kind: 'claim', at: NOW - 50_000, claim: claim('claim-orphan', 'agent-b', 'RQ-TEST-2 needs a worker', 50_000, 300_000) },
    { version: 1, kind: 'claim', at: NOW - 40_000, claim: claim('claim-noname', 'agent-c', 'no job token in this task', 40_000, 300_000) },
  ].map(row => JSON.stringify(row) + '\n').join(''), { mode: 0o600 });
  output = [];
  errors = [];
  vi.spyOn(console, 'log').mockImplementation(value => { output.push(String(value)); });
  vi.spyOn(console, 'error').mockImplementation(value => { errors.push(String(value)); });
});
afterEach(() => { vi.restoreAllMocks(); rmSync(home, { recursive: true, force: true }); });

describe('fleet claim-execution', () => {
  it('is registered and dispatches to the verb', async () => {
    const mod = await FLEET_SUBCOMMAND_LOADERS['claim-execution']!();
    expect(mod.cmdFleetClaimExecution).toBe(cmdFleetClaimExecution);
  });

  it('prints the shared fleet.claim-execution.v1 report under --json', async () => {
    const snapshot = workersSnapshot(NOW, [
      { pid: 4321, job: 'RQ-TEST-1', repo: 'fake/repo', lane: 'lane-a', tier: 'work', ageSeconds: 42 },
    ]);
    expect(await cmdFleetClaimExecution(['--json'], deps(snapshot))).toBe(0);
    const report = JSON.parse(output[0]);
    expect(report.schema).toBe('fleet.claim-execution.v1');
    expect(report.authority).toBe('none');
    expect(report.ledger).toBe('known');
    expect(report.processes).toBe('healthy');
    expect(report.asOf).toBe(new Date(NOW).toISOString());
    expect(report.counts).toEqual({ running: 1, claimedNoWorker: 1, unknown: 1 });
    const byClaim = new Map(report.rows.map((row: { claimId: string }) => [row.claimId, row]));
    expect(byClaim.get('claim-running')).toMatchObject({
      agent: 'agent-a', repo: 'fake/repo', jobId: 'RQ-TEST-1', state: 'RUNNING',
      worker: { pid: 4321, lane: 'lane-a', tier: 'work', ageSeconds: 42 },
    });
    expect(byClaim.get('claim-orphan')).toMatchObject({ jobId: 'RQ-TEST-2', state: 'CLAIMED_NO_WORKER', worker: null });
    expect(byClaim.get('claim-noname')).toMatchObject({ jobId: null, state: 'UNKNOWN', worker: null });
    expect(report.rows.map((row: { claimId: string }) => row.claimId)).toEqual(['claim-noname', 'claim-orphan', 'claim-running']);
    expect(report.note).toContain('Read-only sanitized claim execution evidence');
  });

  it('prints a human summary with per-claim rows by default', async () => {
    const snapshot = workersSnapshot(NOW, [
      { pid: 4321, job: 'RQ-TEST-1', repo: 'fake/repo', lane: 'lane-a', tier: 'work', ageSeconds: 42 },
    ]);
    expect(await cmdFleetClaimExecution([], deps(snapshot))).toBe(0);
    const text = output.join('\n');
    expect(text).toContain(`claim-execution as of ${new Date(NOW).toISOString()}; authority: none`);
    expect(text).toContain('ledger: known; processes: healthy');
    expect(text).toContain('counts: running 1; claimed-no-worker 1; unknown 1');
    expect(text).toContain('claim-running agent-a@fake/repo job=RQ-TEST-1 RUNNING expiresIn=240s worker pid=4321 lane=lane-a tier=work age=42s');
    expect(text).toContain('claim-orphan agent-b@fake/repo job=RQ-TEST-2 CLAIMED_NO_WORKER');
    expect(text).toContain('claim-noname agent-c@fake/repo job=- UNKNOWN');
    expect(errors).toEqual([]);
  });

  it('keeps an unreadable board honest: unavailable ledger, no rows, exit 0', async () => {
    writeFileSync(ledger, 'not a ledger\n');
    expect(await cmdFleetClaimExecution(['--json'], deps(workersSnapshot(NOW, [])))).toBe(0);
    const report = JSON.parse(output[0]);
    expect(report.ledger).toBe('unavailable');
    expect(report.rows).toEqual([]);
    expect(report.counts).toEqual({ running: 0, claimedNoWorker: 0, unknown: 0 });
    expect(report.reasons).toContain('coordination ledger: missing or unreadable');
  });

  it('marks every row UNKNOWN on a stale process snapshot, never RUNNING', async () => {
    const stale = workersSnapshot(NOW - 120_000, [
      { pid: 4321, job: 'RQ-TEST-1', repo: 'fake/repo', lane: 'lane-a', tier: 'work', ageSeconds: 42 },
    ]);
    expect(await cmdFleetClaimExecution(['--json'], deps(stale))).toBe(0);
    const report = JSON.parse(output[0]);
    expect(report.processes).toBe('unavailable');
    expect(report.counts).toEqual({ running: 0, claimedNoWorker: 0, unknown: 3 });
    expect(report.rows.every((row: { state: string }) => row.state === 'UNKNOWN')).toBe(true);
    expect(report.reasons).toContain('process snapshot: older than freshness bound');
  });

  it('refuses unknown arguments with usage on stderr and exit 2', async () => {
    expect(await cmdFleetClaimExecution(['--bogus'], deps(workersSnapshot(NOW, [])))).toBe(2);
    expect(errors.join('\n')).toContain('Usage: ashlr fleet claim-execution [--json]');
    expect(output).toEqual([]);
  });

  it('prints usage and exits 0 on --help without reading any store', async () => {
    expect(await cmdFleetClaimExecution(['--help'], {
      board: () => { throw new Error('must not read'); },
      workers: async () => { throw new Error('must not read'); },
    })).toBe(0);
    expect(output.join('\n')).toContain('Usage: ashlr fleet claim-execution [--json]');
    expect(output.join('\n')).toContain('fleet.claim-execution.v1');
  });
});
