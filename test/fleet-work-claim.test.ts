import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appendBusInbox } from '../src/core/fleet/bus-inbox.js';
import { listCoordination } from '../src/core/agents/claim-store.js';
import { cmdFleetWorkClaim } from '../src/cli/fleet-work-claim.js';
import { cmdFleetWorkClaimNext } from '../src/cli/fleet-work-claim-next.js';
import { resolveFleetSubcommand } from '../src/cli/fleet-subcommand-resolve.js';

const NOW = 1_800_000_000_000;
const TOKEN_RE = /^[a-f0-9]{64}$/;

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'fleet-work-claim-'));
  vi.spyOn(Date, 'now').mockImplementation(() => NOW);
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); rmSync(root, { recursive: true, force: true }); });

const postWork = (jobId: string, claimKeys: string[], to = 'leaders', repo = 'a/b', at = NOW) => {
  const body = { kind: 'work.post', jobId, title: `Job ${jobId}`, repo, claimKeys, provider: 'devin' };
  const posted = appendBusInbox({ id: `w-post-${jobId}`, from: 'agent-1', to, priority: 'P2',
    ttl: 86_400_000, body }, { root, now: () => at });
  expect(posted.status).toBe('posted');
};

const output = () => vi.spyOn(console, 'log').mockImplementation(() => undefined);
const lastJson = (log: ReturnType<typeof output>) => JSON.parse(String(log.mock.calls.at(-1)?.[0]));

describe('fleet work-claim', () => {
  it('is registered under the fleet naming convention', () => {
    expect(resolveFleetSubcommand('work-claim')).toEqual({ module: './fleet-work-claim.js', exportName: 'cmdFleetWorkClaim' });
    expect(resolveFleetSubcommand('work-claim-next')).toEqual({ module: './fleet-work-claim-next.js', exportName: 'cmdFleetWorkClaimNext' });
  });

  it('claims a declared job key in one step and lands the lease', async () => {
    postWork('RQ-J1', ['queue:RQ-J1', 'repo:a/b']);
    const log = output();
    expect(await cmdFleetWorkClaim(['--root', root, '--job', 'RQ-J1', '--lease-ms', '600000',
      '--owner', 'worker-1', '--id', 'op-j1', '--json'])).toBe(0);
    const result = lastJson(log);
    expect(result).toMatchObject({ status: 'acquired', skipped: 0,
      job: { id: 'RQ-J1', owner: 'agent-1', repo: 'a/b', title: 'Job RQ-J1', status: 'queued' },
      scope: { source: 'missing', holds: [] },
      claim: { claimKey: 'queue:RQ-J1', owner: 'worker-1', leaseMs: 600000, leaseUntil: NOW + 600000 } });
    expect(result.claim.token).toMatch(TOKEN_RE);
    expect(listCoordination(root, NOW).claims).toEqual([expect.objectContaining({
      origin: 'resource', key: 'queue:RQ-J1', owner: 'worker-1', live: true })]);
  });

  it('honors an explicit declared key and refuses undeclared or unknown jobs', async () => {
    postWork('RQ-K', ['queue:RQ-K', 'repo:c/d'], 'leaders', 'c/d');
    const log = output();
    expect(await cmdFleetWorkClaim(['--root', root, '--job', 'RQ-K', '--key', 'repo:c/d',
      '--lease-ms', '1000', '--owner', 'w', '--json'])).toBe(0);
    expect(lastJson(log)).toMatchObject({ status: 'acquired', claim: { claimKey: 'repo:c/d' } });
    log.mockClear();
    expect(await cmdFleetWorkClaim(['--root', root, '--job', 'RQ-K', '--key', 'queue:OTHER',
      '--lease-ms', '1000', '--owner', 'w', '--json'])).toBe(1);
    expect(lastJson(log)).toMatchObject({ status: 'refused', reason: 'undeclared-key' });
    log.mockClear();
    expect(await cmdFleetWorkClaim(['--root', root, '--job', 'RQ-GONE', '--lease-ms', '1000',
      '--owner', 'w', '--json'])).toBe(2);
    expect(lastJson(log)).toMatchObject({ status: 'invalid', reason: 'unknown-job' });
  });

  it('reports a live conflict with the holder and never the token', async () => {
    postWork('RQ-C', ['queue:RQ-C']);
    const log = output();
    expect(await cmdFleetWorkClaim(['--root', root, '--job', 'RQ-C', '--lease-ms', '600000',
      '--owner', 'worker-1', '--json'])).toBe(0);
    const first = lastJson(log);
    log.mockClear();
    expect(await cmdFleetWorkClaim(['--root', root, '--job', 'RQ-C', '--lease-ms', '600000',
      '--owner', 'worker-2', '--json'])).toBe(1);
    const second = lastJson(log);
    expect(second).toMatchObject({ status: 'conflict',
      holder: { owner: 'worker-1', claimKey: 'queue:RQ-C', leaseUntil: NOW + 600000 } });
    expect(JSON.stringify(second)).not.toContain(first.claim.token);
  });

  it('frames the echoed job as one bounded untrusted block', async () => {
    postWork('RQ-FRAME', ['queue:RQ-FRAME']);
    const log = output();
    expect(await cmdFleetWorkClaim(['--root', root, '--job', 'RQ-FRAME', '--lease-ms', '1000',
      '--owner', 'w', '--frame', 'claude', '--json'])).toBe(0);
    const wire = lastJson(log);
    expect(wire.status).toBe('acquired');
    expect(wire.framed).toContain('BEGIN UNTRUSTED AGENT BUS JOB CLAIM');
    expect(wire.framed).toContain('RQ-FRAME');
    expect(wire.framed).toContain('END UNTRUSTED AGENT BUS JOB CLAIM');
    expect(wire.framed).not.toContain(wire.claim.token);
    log.mockClear();
    expect(await cmdFleetWorkClaim(['--root', root, '--job', 'RQ-FRAME', '--lease-ms', '1000',
      '--owner', 'w', '--frame', 'gemini', '--json'])).toBe(2);
    expect(log.mock.calls).toHaveLength(0);
  });

  it('refuses malformed flags and missing required values as usage errors', async () => {
    postWork('RQ-1', ['queue:RQ-1']);
    const log = output();
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    for (const args of [
      [], ['--job', 'RQ-1'], ['--lease-ms', '1000'],
      ['--job', 'RQ-1', '--lease-ms', '1000', '--owner', 'w'],
      ['--root', root, '--job', 'RQ-1', '--lease-ms', 'abc', '--owner', 'w', '--json'],
      ['--root', root, '--job', 'RQ-1', '--lease-ms', '1000', '--key', 'not a key', '--owner', 'w', '--json'],
      ['--root', root, '--job', 'RQ-1', '--lease-ms', '1000', '--owner', 'w', '--frame', 'gemini', '--json'],
      ['--root', 'relative/path', '--job', 'RQ-1', '--lease-ms', '1000', '--owner', 'w', '--json'],
      ['--root', root, '--job', 'RQ-1', '--lease-ms', '1000', '--owner', 'w', '--json', '--bogus'],
      ['--root', root, '--job', 'RQ-1', '--job', 'RQ-2', '--lease-ms', '1000', '--owner', 'w', '--json'],
    ]) {
      expect(await cmdFleetWorkClaim(args)).toBe(2);
    }
    expect(log.mock.calls).toHaveLength(0);
    err.mockRestore();
  });

  it('defaults the lease owner to PHM_AGENT_ID', async () => {
    postWork('RQ-ENV', ['queue:RQ-ENV']);
    vi.stubEnv('PHM_AGENT_ID', 'env-worker');
    const log = output();
    expect(await cmdFleetWorkClaim(['--root', root, '--job', 'RQ-ENV', '--lease-ms', '1000', '--json'])).toBe(0);
    expect(lastJson(log)).toMatchObject({ status: 'acquired', claim: { owner: 'env-worker' } });
  });
});

describe('fleet work-claim-next', () => {
  it('claims the next addressed claimable job in one step', async () => {
    postWork('RQ-OLD', ['queue:RQ-OLD'], 'worker-1', 'a/b', NOW - 2_000);
    postWork('RQ-NEW', ['queue:RQ-NEW', 'repo:c/d'], 'worker-1', 'c/d', NOW - 1_000);
    const log = output();
    expect(await cmdFleetWorkClaimNext(['worker-1', '--root', root, '--lease-ms', '600000', '--json'])).toBe(0);
    const result = lastJson(log);
    expect(result).toMatchObject({ status: 'acquired', attempted: 1,
      job: { id: 'RQ-NEW', status: 'queued' },
      claim: { claimKey: 'queue:RQ-NEW', owner: 'worker-1', leaseUntil: NOW + 600000 } });
    expect(result.claim.token).toMatch(TOKEN_RE);
    // A job addressed to someone else is never a candidate for this agent.
    log.mockClear();
    expect(await cmdFleetWorkClaimNext(['worker-2', '--root', root, '--lease-ms', '600000', '--json'])).toBe(0);
    expect(lastJson(log)).toEqual({ status: 'empty', candidates: 0, held: 0, attempted: 0, skipped: 0 });
  });

  it('narrows candidates with the shared feed filters', async () => {
    postWork('RQ-N1', ['queue:RQ-N1'], 'worker-1', 'a/b', NOW - 3_000);
    postWork('RQ-N2', ['queue:RQ-N2'], 'worker-1', 'e/f', NOW - 2_000);
    postWork('RQ-N3', ['queue:RQ-N3'], 'worker-1', 'g/h', NOW - 1_000);
    const log = output();
    expect(await cmdFleetWorkClaimNext(['worker-1', '--root', root, '--lease-ms', '1000',
      '--job', 'RQ-N1', '--json'])).toBe(0);
    expect(lastJson(log)).toMatchObject({ status: 'acquired', job: { id: 'RQ-N1' } });
    log.mockClear();
    expect(await cmdFleetWorkClaimNext(['worker-1', '--root', root, '--lease-ms', '1000',
      '--repo', 'E/F', '--json'])).toBe(0);
    expect(lastJson(log)).toMatchObject({ status: 'acquired', job: { id: 'RQ-N2', repo: 'e/f' } });
    log.mockClear();
    expect(await cmdFleetWorkClaimNext(['worker-1', '--root', root, '--lease-ms', '1000',
      '--key', 'queue:RQ-N3', '--json'])).toBe(0);
    expect(lastJson(log)).toMatchObject({ status: 'acquired', job: { id: 'RQ-N3' },
      claim: { claimKey: 'queue:RQ-N3' } });
  });

  it('waits for work inside the bounded window and answers timeout', async () => {
    const log = output();
    expect(await cmdFleetWorkClaimNext(['worker-1', '--root', root, '--lease-ms', '1000',
      '--wait-ms', '1', '--json'])).toBe(1);
    expect(lastJson(log).status).toBe('timeout');
  });

  it('reports held work honestly on a drained well', async () => {
    postWork('RQ-HELD', ['queue:RQ-HELD'], 'worker-1');
    const log = output();
    // work-claim carries no addressed-to filter, so it takes the job's only
    // declared key for another owner; the addressed claim-next then sees a
    // provably-held candidate, never a dry well and never a widened claim.
    expect(await cmdFleetWorkClaim(['--root', root, '--job', 'RQ-HELD', '--lease-ms', '600000',
      '--owner', 'worker-9', '--json'])).toBe(0);
    log.mockClear();
    expect(await cmdFleetWorkClaimNext(['worker-1', '--root', root, '--lease-ms', '600000',
      '--owner', 'worker-2', '--json'])).toBe(0);
    expect(lastJson(log)).toEqual({ status: 'empty', candidates: 1, held: 1, attempted: 0, skipped: 0 });
  });

  it('refuses malformed flags and missing requirements as usage errors', async () => {
    postWork('RQ-1', ['queue:RQ-1'], 'worker-1');
    const log = output();
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    for (const args of [
      ['--lease-ms', '1000', '--json'],
      ['worker-1', '--lease-ms', '1000'],
      ['worker-1', '--root', root, '--lease-ms', 'abc', '--json'],
      ['worker-1', '--root', root, '--lease-ms', '1000', '--key', 'not a key', '--json'],
      ['worker-1', '--root', root, '--lease-ms', '1000', '--repo', 'not a slug', '--json'],
      ['worker-1', '--root', root, '--lease-ms', '1000', '--provider', 'bogus', '--json'],
      ['worker-1', '--root', root, '--lease-ms', '1000', '--tier', 'bogus', '--json'],
      ['worker-1', '--root', root, '--lease-ms', '1000', '--priority', 'P9', '--json'],
      ['worker-1', '--root', root, '--lease-ms', '1000', '--channel', 'Bad Channel', '--json'],
      ['worker-1', '--root', root, '--lease-ms', '1000', '--result', 'bogus', '--json'],
      ['worker-1', '--root', root, '--lease-ms', '1000', '--since', 'not a time', '--json'],
      ['worker-1', '--root', root, '--lease-ms', '1000', '--contains', '   ', '--json'],
      ['worker-1', '--root', root, '--lease-ms', '1000', '--frame', 'gemini', '--json'],
      ['worker-1', '--root', 'relative', '--lease-ms', '1000', '--json'],
      ['worker-1', 'worker-2', '--root', root, '--lease-ms', '1000', '--json'],
    ]) {
      expect(await cmdFleetWorkClaimNext(args)).toBe(2);
    }
    expect(log.mock.calls).toHaveLength(0);
    err.mockRestore();
  });

  it('defaults the addressed agent and owner to PHM_AGENT_ID', async () => {
    postWork('RQ-ENV2', ['queue:RQ-ENV2'], 'env-agent');
    vi.stubEnv('PHM_AGENT_ID', 'env-agent');
    const log = output();
    expect(await cmdFleetWorkClaimNext(['--root', root, '--lease-ms', '1000', '--json'])).toBe(0);
    expect(lastJson(log)).toMatchObject({ status: 'acquired',
      job: { id: 'RQ-ENV2' }, claim: { owner: 'env-agent' } });
  });
});
