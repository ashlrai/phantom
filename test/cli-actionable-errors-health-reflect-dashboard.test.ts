/**
 * Actionable catch-all failures for `phm health`, `phm reflect`,
 * `phm dashboard`, `phm knowledge` and `phm stack`, plus the
 * shared `commandFailureMessage` helper they use.
 *
 * Each message must say what failed, why (the recognised system cause when
 * there is one), the exact command that fixes it, and point at `--debug` for
 * the stack, which stays hidden by default. Core modules are replaced with
 * vi.doMock factories, so nothing here touches a real install, the real home
 * directory, launchd or the network.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const originalHome = process.env['HOME'];
const originalUserProfile = process.env['USERPROFILE'];
const originalArgv = process.argv;
const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
let tmpHome: string;
let stderr: string[];

const MOCKED = [
  '../src/core/quality/health.js',
  '../src/core/learn/reflect.js',
  '../src/core/integrations/stack.js',
  '../src/core/knowledge/index.js',
];

function eacces(file: string): Error {
  return Object.assign(new Error(`EACCES: permission denied, open '${file}'`), { code: 'EACCES', path: file });
}

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'phm-actionable-catchall-'));
  process.env['HOME'] = tmpHome;
  process.env['USERPROFILE'] = tmpHome;
  process.argv = ['node', 'phm'];
  stderr = [];
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
    stderr.push(String(chunk));
    return true;
  });
  vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => { stderr.push(a.map(String).join(' ') + '\n'); });
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.resetModules();
});

afterEach(() => {
  for (const id of MOCKED) vi.doUnmock(id);
  Object.defineProperty(process, 'platform', originalPlatform);
  process.argv = originalArgv;
  if (originalHome === undefined) delete process.env['HOME'];
  else process.env['HOME'] = originalHome;
  if (originalUserProfile === undefined) delete process.env['USERPROFILE'];
  else process.env['USERPROFILE'] = originalUserProfile;
  fs.rmSync(tmpHome, { recursive: true, force: true });
  vi.restoreAllMocks();
});

const err = () => stderr.join('');

describe('commandFailureMessage', () => {
  it('adds the command fix and the --debug rerun when the cause is not recognised', async () => {
    const { commandFailureMessage } = await import('../src/cli/errors.js');
    const msg = commandFailureMessage('Could not build it', new Error('widget exploded'), 'Run `phm doctor`.', 'thing build');
    expect(msg).toBe('Could not build it: widget exploded\nFix: Run `phm doctor`.\nFor a stack trace, rerun with `phm --debug thing build`.');
  });

  it('prefers the recognised system cause over the generic fix', async () => {
    const { commandFailureMessage } = await import('../src/cli/errors.js');
    const msg = commandFailureMessage('Could not build it', eacces('/x/y.json'), 'GENERIC', 'thing');
    expect(msg).toContain('Why: the operating system denied access (/x/y.json).');
    expect(msg).toContain('Fix: Check ownership with `ls -ld /x/y.json`');
    expect(msg).not.toContain('GENERIC');
    expect(msg).toMatch(/rerun with `phm --debug thing`\.$/);
  });

  it('adds no second fix when the error already names a phm command, and never includes stack frames', async () => {
    const { commandFailureMessage } = await import('../src/cli/errors.js');
    const e = new Error('store is stale; run `phm doctor` first');
    e.message += '\n    at secret (/src/core/x.ts:1:1)';
    const msg = commandFailureMessage('Failed', e, 'GENERIC', 'thing');
    expect(msg).not.toContain('GENERIC');
    expect(msg).not.toContain('Fix:');
    expect(msg).not.toMatch(/^\s+at /m);
  });
});

describe('phm health', () => {
  it('explains a failed report with why, fix and the --debug rerun, without a stack', async () => {
    vi.doMock('../src/core/quality/health.js', () => ({
      computeReport: async () => { throw eacces('/tmp/q/report.json'); },
      computeHealth: async () => { throw new Error('unused'); },
    }));
    const { cmdHealth } = await import('../src/cli/health.js');
    expect(await cmdHealth([])).toBe(1);
    expect(err()).toContain('Could not compute the health report: EACCES');
    expect(err()).toContain('Fix: Check ownership with `ls -ld /tmp/q/report.json`');
    expect(err()).toContain('`phm --debug health`');
    expect(err()).not.toMatch(/^\s+at /m);
  });

  it('falls back to the enrollment fix for an unrecognised failure', async () => {
    vi.doMock('../src/core/quality/health.js', () => ({
      computeReport: async () => { throw new Error('scorer blew up'); },
      computeHealth: async () => { throw new Error('unused'); },
    }));
    const { cmdHealth } = await import('../src/cli/health.js');
    expect(await cmdHealth([])).toBe(1);
    expect(err()).toContain('Could not compute the health report: scorer blew up\nFix: Check the repo is enrolled with `phm enroll list`, then run `phm doctor`.');
  });

  it('names the update command, not a source path, when its modules are missing', async () => {
    vi.doMock('../src/core/quality/health.js', () => { throw new Error('Cannot find module'); });
    const { cmdHealth } = await import('../src/cli/health.js');
    expect(await cmdHealth([])).toBe(1);
    expect(err()).toContain('`phm health` could not load its repo-quality modules');
    expect(err()).toContain('Run `phm update`');
    expect(err()).not.toContain('src/core/quality');
    expect(err()).not.toContain('M27');
  });
});

describe('phm reflect', () => {
  it('explains a failed reflection with a fix and the --debug rerun', async () => {
    vi.doMock('../src/core/learn/reflect.js', () => ({
      buildReflection: () => { throw new Error('runs index unreadable'); },
    }));
    const { cmdReflect } = await import('../src/cli/reflect.js');
    expect(await cmdReflect([])).toBe(1);
    expect(err()).toContain('Could not build the reflection: runs index unreadable\nFix: Run `phm doctor`');
    expect(err()).toContain('`phm --debug reflect`');
  });

  it('names the update command, not a source path, when its modules are missing', async () => {
    vi.doMock('../src/core/learn/reflect.js', () => { throw new Error('Cannot find module'); });
    const { cmdReflect } = await import('../src/cli/reflect.js');
    expect(await cmdReflect([])).toBe(1);
    expect(err()).toContain('`phm reflect` could not load its learning modules');
    expect(err()).not.toContain('src/core/learn');
  });
});

describe('phm dashboard', () => {
  it('points an unknown flag at --help', async () => {
    const { cmdDashboard } = await import('../src/cli/dashboard.js');
    expect(await cmdDashboard(['--bogus'])).toBe(2);
    expect(err()).toContain('Unknown flag: --bogus');
    expect(err()).toContain('Run `phm dashboard --help` for usage.');
  });

  it('explains why the persistent dashboard could not start and offers the foreground fallback', async () => {
    Object.defineProperty(process, 'platform', { ...originalPlatform, value: 'darwin' });
    const { cmdDashboard } = await import('../src/cli/dashboard.js');
    const code = await cmdDashboard([], {
      _queryServeService: () => { throw new Error('launchctl print failed'); },
      _openBrowser: async () => {},
    });
    expect(code).toBe(1);
    expect(err()).toContain('Persistent dashboard unavailable: launchctl print failed\nFix: Use `phm serve --open` in the foreground');
    expect(err()).not.toContain('Error: launchctl');
    expect(err()).toContain('`phm --debug dashboard`');
  });

  it('turns the resident-service refusal every macOS install hits into the foreground fallback', async () => {
    Object.defineProperty(process, 'platform', { ...originalPlatform, value: 'darwin' });
    const runCmd = vi.fn(() => ({ ok: true, stdout: '', stderr: '' }));
    const { cmdDashboard } = await import('../src/cli/dashboard.js');
    const code = await cmdDashboard([], {
      _runCmd: runCmd,
      _queryServeService: () => ({ installed: false, running: false }) as never,
      _openBrowser: async () => {},
    });
    expect(code).toBe(1);
    expect(runCmd).not.toHaveBeenCalled();
    expect(err()).toContain('Persistent dashboard unavailable: resident service install/reinstall/repair/restart authority is unavailable');
    expect(err()).toContain('Fix: Use `phm serve --open` in the foreground');
    expect(err()).not.toMatch(/^\s+at /m);
  });
});

describe('phm knowledge', () => {
  it('names the update command, not a source path, when the index module is missing', async () => {
    vi.doMock('../src/core/knowledge/index.js', () => { throw new Error('Cannot find module'); });
    const { cmdKnowledge } = await import('../src/cli/knowledge.js');
    expect(await cmdKnowledge(['build'])).toBe(1);
    expect(err()).toContain('`phm knowledge build` could not load its knowledge index module');
    expect(err()).toContain('Run `phm update`');
    expect(err()).not.toContain('src/core/knowledge');
    expect(err()).not.toContain('M25');
  });
});

describe('phm stack add/apply', () => {
  function mockStack(code: number | null): void {
    // stack reaches the knowledge index through verify-commands. Vitest keeps the
    // knowledge test's throwing factory across doUnmock and resetModules, so the
    // real module is put back explicitly with a pass-through factory.
    vi.doMock('../src/core/knowledge/index.js', async (orig) => await orig<object>());
    vi.doMock('../src/core/integrations/stack.js', async (orig) => ({
      ...(await orig<object>()),
      stackInstalled: () => true,
      stackRunInteractive: () => ({ ok: false, code }),
    }));
  }

  it('says the tool exited and how to diagnose it', async () => {
    mockStack(3);
    const { cmdStack } = await import('../src/cli/stack.js');
    expect(await cmdStack(['add', 'supabase', '--yes'])).toBe(3);
    expect(err()).toContain('stack add exited 3; its own output above says why.');
    expect(err()).toContain('Fix: run `phm stack doctor` to check the stack configuration, then retry `phm stack add supabase`.');
  });

  it('explains a run that never finished instead of "exited error"', async () => {
    mockStack(null);
    const { cmdStack } = await import('../src/cli/stack.js');
    expect(await cmdStack(['apply', '--yes'])).toBe(1);
    expect(err()).toContain('stack apply did not finish');
    expect(err()).not.toContain('exited error');
  });
});
