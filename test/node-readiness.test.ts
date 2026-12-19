/**
 * node-readiness.test.ts — versioned per-node readiness.json: blockers, capacity,
 * lane triage, atomic write and schema-checked read. Hermetic: tmp dirs only.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import {
  buildNodeReadiness, collectNodeReadiness, NODE_READINESS_SCHEMA, NODE_READINESS_SCHEMA_VERSION,
  readNodeReadinessSnapshot, writeNodeReadinessSnapshot,
} from '../src/core/resources/node-readiness.js';
import { JEV_DISABLE_ENV } from '../src/core/decide/ledger.js';

const NOW = new Date('2026-12-17T19:00:00Z');
const ago = (min: number) => new Date(NOW.getTime() - min * 60_000).toISOString();
const identity = { hostname: 'muse', platform: 'darwin', arch: 'arm64', release: '25.0.0' };
const pool = (over: Record<string, unknown> = {}) => ({ id: 'codex-1', provider: 'codex', available: true, laneCapacity: 2, lanesBusy: 1, ...over });

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ashlr-node-readiness-')); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); vi.unstubAllEnvs(); });

describe('buildNodeReadiness', () => {
  it('is ready with schema, identity and capacity when nothing is wrong', () => {
    const s = buildNodeReadiness({ nodeId: 'muse', identity, now: NOW, pools: [pool(), pool({ id: 'claude-1', provider: 'claude', laneCapacity: 2, lanesBusy: 0 })],
      grants: [{ name: 'full-disk-access', granted: true }],
      cliChecks: [{ id: 'pool-cli:codex', label: 'Pool CLI: codex', status: 'pass', detail: 'Codex 1.2.3' }] });
    expect(s.schema).toBe(NODE_READINESS_SCHEMA);
    expect(s.schemaVersion).toBe(NODE_READINESS_SCHEMA_VERSION);
    expect(s.generatedAt).toBe(NOW.toISOString());
    expect(s.node).toEqual({ id: 'muse', ...identity });
    expect(s.status).toBe('ready');
    expect(s.capacity).toEqual({ lanes: 4, busy: 1, free: 3 });
    expect(s.blockers).toEqual([]);
    expect(s.cli).toHaveLength(1);
  });

  it('blocks on a missing required grant and an outdated CLI, with fix hints', () => {
    const s = buildNodeReadiness({ identity, now: NOW, pools: [pool()],
      grants: [{ name: 'accessibility', granted: false }, { name: 'screen-recording', granted: false, required: false }],
      cliChecks: [{ id: 'pool-cli:claude', label: 'Pool CLI: claude', status: 'fail', detail: 'Claude 1.0; minimum 2.1', fix: 'Update claude' }] });
    expect(s.status).toBe('blocked');
    const byId = Object.fromEntries(s.blockers.map((b) => [b.id, b]));
    expect(byId['grant:accessibility']!.severity).toBe('blocking');
    expect(byId['grant:screen-recording']!.severity).toBe('warning');
    expect(byId['cli:pool-cli:claude']).toMatchObject({ severity: 'blocking', fix: 'Update claude' });
    for (const b of s.blockers) expect(b.fix.length).toBeGreaterThan(0);
  });

  it('degrades on an unavailable pool and blocks when no lanes remain', () => {
    const one = buildNodeReadiness({ identity, now: NOW, pools: [pool(), pool({ id: 'claude-1', available: false, reason: 'weekly limit' })] });
    expect(one.status).toBe('degraded');
    expect(one.blockers.map((b) => b.id)).toEqual(['pool:claude-1']);
    expect(one.capacity.lanes).toBe(2);
    const none = buildNodeReadiness({ identity, now: NOW, pools: [pool({ available: false })] });
    expect(none.status).toBe('blocked');
    expect(none.blockers.map((b) => b.id)).toContain('capacity:none');
  });

  it('clamps nonsense lane counts and control characters', () => {
    const s = buildNodeReadiness({ identity, now: NOW, pools: [pool({ laneCapacity: -3, lanesBusy: Number.NaN }), pool({ id: 'x\u0007y', laneCapacity: 2, lanesBusy: 9 })] });
    expect(s.pools[0]).toMatchObject({ laneCapacity: 0, lanesBusy: 0 });
    expect(s.pools[1]).toMatchObject({ id: 'x y', lanesBusy: 2 });
    expect(s.capacity).toEqual({ lanes: 2, busy: 2, free: 0 });
  });

  it('surfaces stalled and guardrail-stalled lanes as warnings', () => {
    const s = buildNodeReadiness({ identity, now: NOW, pools: [pool()], laneTriage: [
      { id: 'l1', state: 'healthy', path: 'fallback' }, { id: 'l2', state: 'guardrail-stall', path: 'fallback' }, { id: 'l3', state: 'stalled', path: 'fallback' },
    ] });
    expect(s.status).toBe('degraded');
    expect(s.blockers.map((b) => b.id)).toEqual(['lane:l2', 'lane:l3']);
    expect(s.laneTriage).toHaveLength(3);
  });
});

describe('collectNodeReadiness', () => {
  it('uses the injected CLI probe and lane triage', async () => {
    const checkCli = vi.fn(async () => [{ id: 'pool-cli:codex', label: 'Codex', status: 'warn' as const, detail: 'unknown' }]);
    const triageLane = vi.fn(async () => ({ value: 'stalled' as const, path: 'fallback' }));
    const s = await collectNodeReadiness({ identity, now: NOW, pools: [pool()], lanes: [{ id: 'l1', busy: true }] }, { checkCli, triageLane });
    expect(checkCli).toHaveBeenCalledOnce();
    expect(triageLane).toHaveBeenCalledWith({ id: 'l1', busy: true }, NOW.getTime());
    expect(s.laneTriage).toEqual([{ id: 'l1', state: 'stalled', path: 'fallback' }]);
    expect(s.status).toBe('degraded');
  });

  it('skips the CLI probe when checks are supplied and degrades when the probe throws', async () => {
    const checkCli = vi.fn(async () => { throw new Error('boom'); });
    const supplied = await collectNodeReadiness({ identity, now: NOW, cliChecks: [] }, { checkCli });
    expect(checkCli).not.toHaveBeenCalled();
    expect(supplied.status).toBe('ready');
    const failed = await collectNodeReadiness({ identity, now: NOW }, { checkCli });
    expect(failed.blockers.map((b) => b.id)).toEqual(['cli:pool-cli-probe']);
  });

  it('triages lanes through decideLaneStall heuristics when Jev is off', async () => {
    vi.stubEnv(JEV_DISABLE_ENV, '1');
    const s = await collectNodeReadiness({ identity, now: NOW, cliChecks: [], pools: [pool()], lanes: [
      { id: 'quiet', busy: true, lastProgressAt: ago(60) },
      { id: 'prompt', busy: true, lastProgressAt: ago(1), lastOutput: 'Waiting for approval' },
      { id: 'free', busy: false },
    ] });
    const states = Object.fromEntries((s.laneTriage ?? []).map((l) => [l.id, l.state]));
    expect(states).toEqual({ quiet: 'stalled', prompt: 'guardrail-stall', free: 'idle' });
  });
});

describe('write/read readiness.json', () => {
  it('round-trips atomically with owner-only mode and no temp leftovers', () => {
    const file = path.join(dir, 'nested', 'readiness.json');
    const snap = buildNodeReadiness({ identity, now: NOW, pools: [pool()] });
    expect(writeNodeReadinessSnapshot(snap, file)).toBe(file);
    expect(readNodeReadinessSnapshot(file)).toEqual(snap);
    expect(fs.readdirSync(path.dirname(file))).toEqual(['readiness.json']);
    if (process.platform !== 'win32') expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });

  it('rejects missing, corrupt and other-version files', () => {
    const file = path.join(dir, 'readiness.json');
    expect(readNodeReadinessSnapshot(file)).toBeNull();
    fs.writeFileSync(file, '{nope');
    expect(readNodeReadinessSnapshot(file)).toBeNull();
    const snap = buildNodeReadiness({ identity, now: NOW });
    fs.writeFileSync(file, JSON.stringify({ ...snap, schemaVersion: 2 }));
    expect(readNodeReadinessSnapshot(file)).toBeNull();
    fs.writeFileSync(file, JSON.stringify({ ...snap, status: 'great' }));
    expect(readNodeReadinessSnapshot(file)).toBeNull();
  });
});
