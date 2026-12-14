import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { listCoordination } from '../src/core/agents/claim-store.js';
import { cmdFleetBusClaimKey } from '../src/cli/fleet-bus-claim-key.js';
import { resolveFleetSubcommand } from '../src/cli/fleet-subcommand-resolve.js';

const NOW = 1_800_000_000_000;
const TOKEN_RE = /^[a-f0-9]{64}$/;

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'fleet-bus-claim-key-'));
  vi.spyOn(Date, 'now').mockImplementation(() => NOW);
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); rmSync(root, { recursive: true, force: true }); });

const output = () => vi.spyOn(console, 'log').mockImplementation(() => undefined);
const lastJson = (log: ReturnType<typeof output>) => JSON.parse(String(log.mock.calls.at(-1)?.[0]));
const acquire = (key: string, owner: string, leaseMs = '600000', id = 'op-1') =>
  ['acquire', '--root', root, '--key', key, '--lease-ms', leaseMs, '--owner', owner, '--id', id, '--json'];

describe('fleet bus-claim-key', () => {
  it('is registered under the fleet naming convention', () => {
    expect(resolveFleetSubcommand('bus-claim-key')).toEqual({ module: './fleet-bus-claim-key.js', exportName: 'cmdFleetBusClaimKey' });
  });

  it('acquires a claim key and lands the lease in the shared coordination table', async () => {
    const log = output();
    expect(await cmdFleetBusClaimKey(acquire('queue:RQ-X', 'worker-1'))).toBe(0);
    const result = lastJson(log);
    expect(result).toMatchObject({ v: 2, status: 'acquired',
      claim: { claimKey: 'queue:RQ-X', owner: 'worker-1', leaseMs: 600000, leaseUntil: NOW + 600000 } });
    expect(result.claim.token).toMatch(TOKEN_RE);
    expect(listCoordination(root, NOW).claims).toEqual([expect.objectContaining({
      origin: 'resource', key: 'queue:RQ-X', owner: 'worker-1', live: true })]);
  });

  it('conflicts across claim-key kinds the overlap rules join, naming the holder and never the token', async () => {
    const log = output();
    expect(await cmdFleetBusClaimKey(acquire('repo:a/b', 'worker-1'))).toBe(0);
    const first = lastJson(log);
    log.mockClear();
    // path:a/b:src/** overlaps repo:a/b under the shared claim-key grammar —
    // the same conflict the agents bus claim spelling and the MCP claim op decide.
    expect(await cmdFleetBusClaimKey(acquire('path:a/b:src/**', 'worker-2', '600000', 'op-2'))).toBe(1);
    const second = lastJson(log);
    expect(second).toMatchObject({ v: 2, status: 'conflict',
      holder: { owner: 'worker-1', claimKey: 'repo:a/b', leaseUntil: NOW + 600000 } });
    expect(JSON.stringify(second)).not.toContain(first.claim.token);
    expect(listCoordination(root, NOW).claims).toHaveLength(1);
  });

  it('renews the live lease the token names and refuses a mismatched token', async () => {
    const log = output();
    expect(await cmdFleetBusClaimKey(acquire('queue:RQ-R', 'worker-1'))).toBe(0);
    const token = lastJson(log).claim.token;
    log.mockClear();
    // Renew re-anchors the lease at now + the originally leased duration — a
    // requested duration past the original leaseMs is an honest 'invalid'.
    vi.spyOn(Date, 'now').mockImplementation(() => NOW + 1_000);
    expect(await cmdFleetBusClaimKey(['renew', '--root', root, '--key', 'queue:RQ-R',
      '--token', token, '--lease-ms', '600000', '--json'])).toBe(0);
    expect(lastJson(log)).toMatchObject({ v: 2, status: 'renewed',
      claim: { claimKey: 'queue:RQ-R', leaseUntil: NOW + 1_000 + 600000 } });
    log.mockClear();
    expect(await cmdFleetBusClaimKey(['renew', '--root', root, '--key', 'queue:RQ-R',
      '--token', token, '--lease-ms', '600001', '--json'])).toBe(2);
    expect(lastJson(log)).toEqual({ v: 2, status: 'invalid' });
    log.mockClear();
    expect(await cmdFleetBusClaimKey(['renew', '--root', root, '--key', 'queue:RQ-R',
      '--token', 'f'.repeat(64), '--lease-ms', '600000', '--json'])).toBe(1);
    expect(lastJson(log)).toEqual({ v: 2, status: 'mismatched-token' });
  });

  it('releases and completes a lease, freeing the key for the next acquirer', async () => {
    const log = output();
    expect(await cmdFleetBusClaimKey(acquire('pr:a/b#7', 'worker-1'))).toBe(0);
    const token = lastJson(log).claim.token;
    log.mockClear();
    expect(await cmdFleetBusClaimKey(['release', '--root', root, '--key', 'pr:a/b#7',
      '--token', token, '--outcome', 'released', '--json'])).toBe(0);
    expect(lastJson(log)).toEqual({ v: 2, status: 'released', claimKey: 'pr:a/b#7' });
    log.mockClear();
    expect(await cmdFleetBusClaimKey(acquire('pr:a/b#7', 'worker-2', '600000', 'op-9'))).toBe(0);
    const second = lastJson(log);
    expect(second.status).toBe('acquired');
    log.mockClear();
    expect(await cmdFleetBusClaimKey(['release', '--root', root, '--key', 'pr:a/b#7',
      '--token', second.claim.token, '--outcome', 'completed', '--json'])).toBe(0);
    expect(lastJson(log)).toEqual({ v: 2, status: 'completed', claimKey: 'pr:a/b#7' });
  });

  it('replays a retried acquire under the same operation id instead of double-leasing', async () => {
    const log = output();
    expect(await cmdFleetBusClaimKey(acquire('queue:RQ-IDEM', 'worker-1', '600000', 'op-same'))).toBe(0);
    log.mockClear();
    expect(await cmdFleetBusClaimKey(acquire('queue:RQ-IDEM', 'worker-1', '600000', 'op-same'))).toBe(0);
    expect(lastJson(log).status).toBe('acquired');
    expect(listCoordination(root, NOW).claims).toHaveLength(1);
  });

  it('refuses malformed flags, out-of-scope flags and missing requirements as usage errors', async () => {
    const log = output();
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    for (const args of [
      [], ['bogus'],
      ['acquire'], ['acquire', '--json'],
      ['acquire', '--root', root, '--key', 'not a key', '--lease-ms', '1000', '--owner', 'w', '--json'],
      ['acquire', '--root', root, '--key', 'queue:RQ-1', '--owner', 'w', '--json'],
      ['acquire', '--root', root, '--key', 'queue:RQ-1', '--lease-ms', 'abc', '--owner', 'w', '--json'],
      ['acquire', '--root', root, '--key', 'queue:RQ-1', '--lease-ms', '1000', '--owner', 'w'],
      ['acquire', '--root', 'relative/path', '--key', 'queue:RQ-1', '--lease-ms', '1000', '--owner', 'w', '--json'],
      ['acquire', '--root', root, '--key', 'queue:RQ-1', '--lease-ms', '1000', '--owner', 'w', '--token', 'f'.repeat(64), '--json'],
      ['acquire', '--root', root, '--key', 'queue:RQ-1', '--lease-ms', '1000', '--owner', 'w', '--outcome', 'released', '--json'],
      ['renew', '--root', root, '--key', 'queue:RQ-1', '--token', 'f'.repeat(64), '--lease-ms', '1000', '--owner', 'w', '--json'],
      ['renew', '--root', root, '--key', 'queue:RQ-1', '--token', 'f'.repeat(64), '--lease-ms', '1000'],
      ['release', '--root', root, '--key', 'queue:RQ-1', '--token', 'f'.repeat(64), '--outcome', 'bogus', '--json'],
      ['release', '--root', root, '--key', 'queue:RQ-1', '--token', 'f'.repeat(64), '--outcome', 'released', '--lease-ms', '1000', '--json'],
      ['release', '--root', root, '--key', 'queue:RQ-1', '--outcome', 'released', '--json'],
      ['acquire', '--root', root, '--key', 'queue:RQ-1', '--key', 'queue:RQ-2', '--lease-ms', '1000', '--owner', 'w', '--json'],
      ['acquire', '--root', root, '--key', 'queue:RQ-1', '--lease-ms', '1000', '--owner', 'w', '--json', '--bogus'],
      ['acquire', 'extra', '--root', root, '--key', 'queue:RQ-1', '--lease-ms', '1000', '--owner', 'w', '--json'],
    ]) {
      expect(await cmdFleetBusClaimKey(args)).toBe(2);
    }
    expect(log.mock.calls).toHaveLength(0);
    err.mockRestore();
  });

  it('answers invalid with exit 2 when the body fails the v2 schema bounds', async () => {
    const log = output();
    expect(await cmdFleetBusClaimKey(acquire('queue:RQ-BIG', 'w', '3600001'))).toBe(2);
    expect(lastJson(log)).toEqual({ v: 2, status: 'invalid' });
    log.mockClear();
    expect(await cmdFleetBusClaimKey(['renew', '--root', root, '--key', 'queue:RQ-1',
      '--token', 'not-hex', '--lease-ms', '1000', '--json'])).toBe(2);
    expect(lastJson(log)).toEqual({ v: 2, status: 'invalid' });
  });

  it('defaults the lease owner to PHM_AGENT_ID and refuses without either', async () => {
    vi.stubEnv('PHM_AGENT_ID', 'env-worker');
    const log = output();
    expect(await cmdFleetBusClaimKey(['acquire', '--root', root, '--key', 'queue:RQ-ENV',
      '--lease-ms', '1000', '--json'])).toBe(0);
    expect(lastJson(log)).toMatchObject({ status: 'acquired', claim: { owner: 'env-worker' } });
    vi.stubEnv('PHM_AGENT_ID', '');
    log.mockClear();
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(await cmdFleetBusClaimKey(['acquire', '--root', root, '--key', 'queue:RQ-ENV2',
      '--lease-ms', '1000', '--json'])).toBe(2);
    err.mockRestore();
  });
});
