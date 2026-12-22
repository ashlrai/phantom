/**
 * Bare failure lines in the estates, merge-path, receipt and fleet read-only
 * verbs now say what happened, why, and the command to run next. In-process
 * only: no CLI spawn, no real home directory, no network.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/core/merge-path.js', () => ({
  probeMergePath: vi.fn(async () => { throw Object.assign(new Error('spawn gh ENOENT'), { code: 'ENOENT', syscall: 'spawn gh' }); }),
}));
vi.mock('../src/core/fleet/context-pack.js', () => ({
  buildContextPack: vi.fn(async () => { throw new Error('queue folder unreadable'); }),
}));

import { cmdDoctorMergePath } from '../src/cli/doctor-merge-path.js';
import { cmdEstates } from '../src/cli/estates.js';
import { cmdReceipt } from '../src/cli/engineering-receipt.js';
import { cmdFleetCiPlan } from '../src/cli/fleet-ci-plan.js';
import { cmdFleetContextPack } from '../src/cli/fleet-context-pack.js';
import { cmdFleetDiffScan } from '../src/cli/fleet-diff-scan.js';
import { cmdFleetDiskSweep } from '../src/cli/fleet-disk-sweep.js';
import { cmdFleetGhosts } from '../src/cli/fleet-ghosts.js';
import { cmdFleetGmailArchivePlan } from '../src/cli/fleet-gmail-archive-plan.js';
import { cmdFleetGmailTriage } from '../src/cli/fleet-gmail-triage.js';

const dirs: string[] = [];
const cwd = process.cwd();
afterEach(async () => {
  process.chdir(cwd);
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

async function scratch(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'phm-errmsg-fleet-'));
  dirs.push(dir);
  return dir;
}

async function run(fn: () => Promise<number | void>): Promise<{ code: number; err: string }> {
  const err: string[] = [];
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation((m?: unknown) => { err.push(String(m ?? '')); });
  process.exitCode = undefined;
  const returned = await fn();
  const code = typeof returned === 'number' ? returned : Number(process.exitCode ?? 0);
  process.exitCode = undefined;
  return { code, err: err.join('\n') };
}

function expectNoStack(text: string): void {
  expect(text).not.toMatch(/\n\s+at /);
}

describe('fleet and estate verb errors carry a fix', () => {
  it('estates --repo without a value shows an example', async () => {
    const r = await run(() => cmdEstates(['--repo']));
    expect(r.code).toBe(2);
    expect(r.err).toContain('`phm estates --repo owner/name`');
  });

  it('doctor merge-path explains a missing gh and offers --debug', async () => {
    const r = await run(() => cmdDoctorMergePath(['--repo', 'a/b']));
    expect(r.code).toBe(1);
    expect(r.err).toContain('Merge path probe failed');
    expect(r.err).toContain('`gh` is not installed');
    expect(r.err).toContain('phm --debug doctor merge-path');
    expectNoStack(r.err);
  });

  it('fleet context-pack names the job lookup', async () => {
    const r = await run(() => cmdFleetContextPack(['build', '--job', 'j1', '--lane', 'claude']));
    expect(r.code).toBe(1);
    expect(r.err).toContain('Context pack build failed: queue folder unreadable');
    expect(r.err).toContain('`phm jobs`');
  });

  it('fleet diff-scan outside a worktree says how to point it at one', async () => {
    const dir = await scratch();
    const r = await run(() => cmdFleetDiffScan(['--json', '--dir', join(dir, 'missing')]));
    expect(r.code).toBe(1);
    expect(r.err).toContain('`git -C <dir> rev-parse HEAD`');
  });

  it('fleet ghosts names ASHLR_RUNS_DIR for an unreadable queue and a thrown read', async () => {
    const unknown = await run(() => cmdFleetGhosts([], async () => ({ known: false, jobs: [] }) as never));
    expect(unknown.code).toBe(1);
    expect(unknown.err).toContain('ASHLR_RUNS_DIR');
    const thrown = await run(() => cmdFleetGhosts([], async () => { throw new Error('x'); }));
    expect(thrown.code).toBe(1);
    expect(thrown.err).toContain('ASHLR_RUNS_DIR');
  });

  it('fleet ci-plan outside a repo root says where to run it', async () => {
    process.chdir(await scratch());
    const r = await run(() => cmdFleetCiPlan([]));
    expect(r.code).toBe(2);
    expect(r.err).toContain('run from the repository root');
  });

  it.each([
    ['gmail triage', cmdFleetGmailTriage],
    ['gmail archive plan', cmdFleetGmailArchivePlan],
  ])('%s asks for --dir with an example and checks a bad one', async (_name, cmd) => {
    const missing = await run(() => cmd([]));
    expect(missing.code).toBe(2);
    expect(missing.err).toContain('--dir ~/Mail/inbox');
    const dir = await scratch();
    const bad = await run(() => cmd(['--dir', join(dir, 'nope')]));
    expect(bad.code).toBe(2);
    expect(bad.err).toContain('`ls <dir>`');
  });

  it('engineering receipt names both input flags when a file is unreadable', async () => {
    vi.stubEnv('PHANTOM_RECEIPTS', '1');
    const dir = await scratch();
    const r = await run(() => cmdReceipt(['--events', join(dir, 'none.jsonl')]));
    expect(r.code).toBe(1);
    expect(r.err).toContain('--events and --claims');
  });

  it('disk-sweep --history rejects write flags with the working form', async () => {
    const r = await run(() => cmdFleetDiskSweep(['--history', '3', '--force']));
    expect(r.code).toBe(2);
    expect(r.err).toContain('`phm fleet disk-sweep --history <n>`');
  });
});
