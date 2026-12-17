/**
 * `phm vercel` CLI contract (src/cli/vercel.ts): read-only ls/logs over a
 * linked project, exit codes, the --json shapes, and refusal of unknown
 * flags before any `vercel` spawn. The integration's parsing is pinned by
 * test/m18.vercel.test.ts; here `node:child_process` is mocked the same way
 * so no real `vercel` binary ever runs.
 */
import type { SpawnSyncReturns } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const spawnCalls: string[][] = [];
let spawnStdout: string | null = '[]';

vi.mock('node:child_process', () => ({
  spawnSync: (_cmd: string, args: string[]): SpawnSyncReturns<string> => {
    spawnCalls.push([...args]);
    return spawnStdout === null
      ? { pid: 1, output: [], stdout: '', stderr: '', status: 1, signal: null }
      : { pid: 1, output: [], stdout: spawnStdout, stderr: '', status: 0, signal: null };
  },
  execFileSync: () => { throw new Error('execFileSync not expected'); },
}));

const { cmdVercel } = await import('../src/cli/vercel.js');

const DEPLOYS = JSON.stringify({
  deployments: [
    { url: 'app-new.vercel.app', state: 'READY', createdAt: '2026-12-01T00:00:00.000Z', target: 'production' },
    { url: 'app-old.vercel.app', state: 'ERROR', createdAt: '2026-11-30T00:00:00.000Z', target: 'preview' },
  ],
});

let dir: string;
let out: string;
let err: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cli-vercel-'));
  spawnCalls.length = 0;
  spawnStdout = '[]';
  out = '';
  err = '';
  // Hermetic PATH: Secrets discovery walks PATH and fails closed on an
  // unreadable entry, so the host PATH must not decide whether `vercel` runs.
  const bin = join(dir, 'empty-bin');
  mkdirSync(bin);
  vi.stubEnv('PATH', bin);
  vi.spyOn(process, 'cwd').mockReturnValue(dir);
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => { out += String(chunk); return true; });
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => { err += String(chunk); return true; });
  vi.spyOn(console, 'log').mockImplementation((...parts: unknown[]) => { out += `${parts.join(' ')}\n`; });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

function link(): void {
  mkdirSync(join(dir, '.vercel'));
  writeFileSync(join(dir, '.vercel', 'project.json'), '{"projectId":"prj_fake","orgId":"team_fake"}');
}

async function json(...args: string[]): Promise<{ code: number; body: Record<string, unknown> }> {
  out = '';
  const code = await cmdVercel(args);
  return { code, body: JSON.parse(out) as Record<string, unknown> };
}

describe('phm vercel ls', () => {
  it('reports an unlinked directory without spawning vercel', async () => {
    expect(await json('ls', '--json')).toEqual({ code: 0, body: { linked: false, deploys: [] } });
    expect(spawnCalls).toEqual([]);
    expect(await cmdVercel(['ls'])).toBe(0);
    expect(out).toContain('vercel link');
  });

  it('lists the linked project deployments, latest first, through read-only `vercel ls`', async () => {
    link();
    spawnStdout = DEPLOYS;
    const { code, body } = await json('ls', '--json');
    expect(code).toBe(0);
    expect(body).toMatchObject({
      linked: true,
      status: { linked: true, latestState: 'READY', url: 'app-new.vercel.app' },
      deploys: [
        { url: 'app-new.vercel.app', state: 'READY', target: 'production' },
        { url: 'app-old.vercel.app', state: 'ERROR', target: 'preview' },
      ],
    });
    expect(spawnCalls.length).toBeGreaterThan(0);
    for (const args of spawnCalls) expect(args.slice(-3)).toEqual(['ls', '--format', 'json']);
  });

  it('renders a table in text mode and an empty-state line when there are no deployments', async () => {
    link();
    spawnStdout = DEPLOYS;
    expect(await cmdVercel(['list'])).toBe(0);
    expect(out).toContain('Vercel Deployments');
    expect(out).toContain('app-new.vercel.app');
    expect(out).toContain('app-old.vercel.app');

    spawnStdout = '[]';
    out = '';
    expect(await cmdVercel(['ls'])).toBe(0);
    expect(out).toContain('No deployments found.');
  });
});

describe('phm vercel logs', () => {
  it('reports the latest deployment URL and state', async () => {
    link();
    spawnStdout = DEPLOYS;
    expect(await json('logs', '--json')).toEqual({
      code: 0,
      body: { linked: true, latestUrl: 'app-new.vercel.app', latestState: 'READY' },
    });
    out = '';
    expect(await cmdVercel(['log'])).toBe(0);
    expect(out).toContain('app-new.vercel.app');
    expect(out).toContain('vercel logs app-new.vercel.app');
  });

  it('keeps a linked project with no deployment linked instead of reporting it unlinked', async () => {
    // Regression: a linked project with zero deployments answered
    // {linked:false}, sending the user to `vercel link` for nothing.
    link();
    spawnStdout = '[]';
    expect(await json('logs', '--json')).toEqual({
      code: 0,
      body: { linked: true, latestUrl: null, latestState: null },
    });
    out = '';
    expect(await cmdVercel(['logs'])).toBe(0);
    expect(out).toContain('no deployment found yet');
    expect(out).not.toContain('vercel link');
  });

  it('reports an unlinked directory', async () => {
    expect(await json('logs', '--json')).toEqual({ code: 0, body: { linked: false, logs: null } });
  });

  it('degrades to unlinked when the vercel CLI fails', async () => {
    link();
    spawnStdout = null;
    expect(await json('logs', '--json')).toEqual({ code: 0, body: { linked: false, logs: null } });
  });
});

describe('phm vercel dispatch', () => {
  it('prints help with exit 0 for no verb, help, or --help, without spawning', async () => {
    for (const args of [[], ['help'], ['ls', '--help'], ['logs', '-h']]) {
      out = '';
      expect(await cmdVercel(args), args.join(' ')).toBe(0);
      expect(out).toContain('ashlr vercel');
    }
    expect(spawnCalls).toEqual([]);
  });

  it('refuses an unknown verb with exit 2', async () => {
    expect(await cmdVercel(['deploy'])).toBe(2);
    expect(err).toContain('unknown vercel subcommand');
    expect(spawnCalls).toEqual([]);
  });

  it('refuses an unknown flag with exit 2 before any vercel spawn', async () => {
    // Regression: `ls --jsno` silently printed the text view.
    link();
    for (const args of [['ls', '--jsno'], ['logs', '--prod']]) {
      err = '';
      out = '';
      expect(await cmdVercel(args), args.join(' ')).toBe(2);
      expect(err).toContain(`unknown option: ${args[1]}`);
      expect(out).toBe('');
    }
    expect(spawnCalls).toEqual([]);
  });
});
