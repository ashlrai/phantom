/**
 * `phm sandbox` and `phm enroll` failures say what happened, why, and the
 * exact command to run next, and never print a stack trace.
 *
 * The sandbox core is mocked, so nothing here touches a home directory, a git
 * repository or the enrollment registry.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const worktree = vi.hoisted(() => ({
  listSandboxes: vi.fn(),
  sandboxDiff: vi.fn(),
  removeSandbox: vi.fn(),
  sandboxInventory: vi.fn(),
  sweepOrphanSandboxesDetailed: vi.fn(),
  ORPHAN_STALE_MS: 6 * 60 * 60_000,
}));
const policy = vi.hoisted(() => ({
  readEnrollmentRegistry: vi.fn(),
  enroll: vi.fn(),
  unenroll: vi.fn(),
  killSwitchOn: vi.fn(),
  setKill: vi.fn(),
}));

vi.mock('../src/core/sandbox/worktree.js', () => worktree);
vi.mock('../src/core/sandbox/policy.js', () => policy);

import { cmdEnroll, cmdSandbox } from '../src/cli/sandbox.js';

const SANDBOX = {
  id: 'sb-20261216-abc123',
  sourceRepo: '/repos/app',
  worktreePath: '/state/sandboxes/sb-20261216-abc123',
  branch: 'ashlr/sandbox/sb-20261216-abc123',
  baseHead: 'deadbeef',
  createdAt: '2026-12-16T00:00:00.000Z',
};
const CLEAN_INVENTORY = { totalHomes: 1, validHomes: 1, malformedHomes: 0, unsafeEntries: 0 };
const EMPTY_SWEEP = {
  completed: [], residual: [], refused: [], unavailable: [], unexpectedErrors: [], inventory: CLEAN_INVENTORY,
};

let stderr = '';
let stdout = '';

async function run(command: () => Promise<number>): Promise<number> {
  stderr = '';
  stdout = '';
  return command();
}

/** Every actionable failure carries the three parts, and no stack frame. */
function expectActionable(text: string): void {
  expect(text).toMatch(/^error: /);
  expect(text).toMatch(/\nWhy: \S/);
  expect(text).toMatch(/\nFix: .*`[^`]+`/);
  expect(text).not.toMatch(/^\s+at /m);
}

beforeEach(() => {
  for (const mock of [...Object.values(worktree), ...Object.values(policy)]) {
    if (typeof mock === 'function') mock.mockReset();
  }
  worktree.listSandboxes.mockReturnValue([SANDBOX]);
  worktree.sandboxInventory.mockReturnValue(CLEAN_INVENTORY);
  policy.killSwitchOn.mockReturnValue(false);
  vi.spyOn(console, 'error').mockImplementation((...args) => { stderr += `${args.join(' ')}\n`; });
  vi.spyOn(console, 'log').mockImplementation((...args) => { stdout += `${args.join(' ')}\n`; });
  vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => {
    stdout += String(chunk);
    return true;
  }) as typeof process.stdout.write);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('phm sandbox errors', () => {
  it.each(['diff', 'cleanup'] as const)('%s without an id points at `sandbox list`', async (verb) => {
    expect(await run(() => cmdSandbox([verb]))).toBe(2);
    expectActionable(stderr);
    expect(stderr).toContain(`Usage: ashlr sandbox ${verb} <id>`);
    expect(stderr).toContain('Why: no sandbox id was given.');
    expect(stderr).toContain('`ashlr sandbox list`');
    expect(worktree.listSandboxes).not.toHaveBeenCalled();
  });

  it('offers the full id when a prefix matches exactly one sandbox', async () => {
    expect(await run(() => cmdSandbox(['diff', 'sb-2026']))).toBe(1);
    expectActionable(stderr);
    expect(stderr).toContain('Sandbox not found: sb-2026');
    expect(stderr).toContain(`Fix: Did you mean \`ashlr sandbox diff ${SANDBOX.id}\`?`);
    expect(worktree.sandboxDiff).not.toHaveBeenCalled();
  });

  it('says there is nothing to clean up when no sandbox is active', async () => {
    worktree.listSandboxes.mockReturnValue([]);
    expect(await run(() => cmdSandbox(['cleanup', 'sb-gone']))).toBe(1);
    expectActionable(stderr);
    expect(stderr).toContain('Why: there are no active sandboxes');
    expect(stderr).toContain('Fix: List active ids with `ashlr sandbox list`.');
    expect(worktree.removeSandbox).not.toHaveBeenCalled();
  });

  it('reports a failed diff with its cause and a next step, without a stack trace', async () => {
    const boom = new Error('fatal: bad revision deadbeef');
    boom.stack = 'Error: fatal: bad revision deadbeef\n    at sandboxDiff (worktree.js:1:1)';
    worktree.sandboxDiff.mockImplementation(() => { throw boom; });
    expect(await run(() => cmdSandbox(['diff', SANDBOX.id]))).toBe(1);
    expect(stderr).toContain(`error: Could not diff sandbox ${SANDBOX.id}: fatal: bad revision deadbeef`);
    expect(stderr).toContain(`\`ashlr sandbox cleanup ${SANDBOX.id}\``);
    expect(stderr).not.toContain('worktree.js');
  });

  it('gives the retry command when a cleanup is only partly done', async () => {
    worktree.removeSandbox.mockReturnValue({
      status: 'residual', retryable: true, failureClasses: ['cleanup-locked', 'worktree-remaining'],
    });
    expect(await run(() => cmdSandbox(['cleanup', SANDBOX.id]))).toBe(1);
    expectActionable(stderr);
    expect(stderr).toContain(`Sandbox ${SANDBOX.id} was only partly removed (residual).`);
    expect(stderr).toContain('Why: cleanup stopped at: cleanup-locked, worktree-remaining.');
    expect(stderr).toContain(`Fix: Retry with \`ashlr sandbox cleanup ${SANDBOX.id}\`.`);
  });

  it('names the folder to inspect when a cleanup is refused for safety', async () => {
    worktree.removeSandbox.mockReturnValue({ status: 'refused', retryable: false, failureClasses: ['unsafe-metadata'] });
    expect(await run(() => cmdSandbox(['cleanup', SANDBOX.id]))).toBe(1);
    expectActionable(stderr);
    expect(stderr).toContain('requires operator inspection');
    expect(stderr).toContain('Why: a safety check failed (unsafe-metadata)');
    expect(stderr).toContain(`\`ls -la ${SANDBOX.worktreePath}\``);
    expect(stderr).not.toContain('Retry with');
  });

  it('explains a permission failure during cleanup once, with the system hint', async () => {
    worktree.removeSandbox.mockImplementation(() => {
      throw Object.assign(new Error("EACCES: permission denied, rmdir '/state/sandboxes/x'"), {
        code: 'EACCES', path: '/state/sandboxes/x',
      });
    });
    expect(await run(() => cmdSandbox(['cleanup', SANDBOX.id]))).toBe(1);
    expectActionable(stderr);
    expect(stderr).toContain(`Could not remove sandbox ${SANDBOX.id}: EACCES`);
    expect(stderr).toContain('Why: the operating system denied access (/state/sandboxes/x).');
    expect(stderr.match(/\nFix: /g)).toHaveLength(1);
  });

  it('lists the sandboxes gc left behind and how to retry them', async () => {
    worktree.sweepOrphanSandboxesDetailed.mockReturnValue({
      ...EMPTY_SWEEP, completed: ['sb-done'], residual: ['sb-stuck'], refused: ['sb-refused'],
    });
    expect(await run(() => cmdSandbox(['gc']))).toBe(1);
    expect(stdout).toContain('sb-done');
    expect(stderr).toContain('2 stale sandbox cleanup(s) remain incomplete.');
    expect(stderr).toContain('sb-stuck');
    expect(stderr).toContain('sb-refused');
    expect(stderr).toContain('Fix: retry one with `ashlr sandbox cleanup <id>`');
    expect(worktree.sweepOrphanSandboxesDetailed).toHaveBeenCalledWith({ staleMs: worktree.ORPHAN_STALE_MS });
  });

  it('points at doctor when gc finds only entries it cannot classify', async () => {
    worktree.sweepOrphanSandboxesDetailed.mockReturnValue({
      ...EMPTY_SWEEP, inventory: { ...CLEAN_INVENTORY, unsafeEntries: 2 },
    });
    expect(await run(() => cmdSandbox(['gc']))).toBe(1);
    expect(stderr).toContain('2 sandbox filesystem entry(s) require operator inspection.');
    expect(stderr).toContain('Fix: run `ashlr doctor`');
    expect(stderr).not.toContain('sandbox cleanup <id>');
  });

  it('reports a gc crash with its cause and the command to re-run', async () => {
    worktree.sweepOrphanSandboxesDetailed.mockImplementation(() => { throw new Error('sandbox root unreadable'); });
    expect(await run(() => cmdSandbox(['gc']))).toBe(1);
    expect(stderr).toContain('error: Sandbox gc stopped before it finished: sandbox root unreadable');
    expect(stderr).toContain('Fix: Run `ashlr sandbox gc` again');
  });

  it('adds the repair commands to the malformed-home warning on list', async () => {
    worktree.sandboxInventory.mockReturnValue({ ...CLEAN_INVENTORY, malformedHomes: 1 });
    expect(await run(() => cmdSandbox(['list']))).toBe(0);
    expect(stderr).toContain('warning: 1 malformed sandbox home(s)');
    expect(stderr).toContain('Fix: run `ashlr sandbox gc`');
  });

  it('suggests the nearest subcommand for a typo', async () => {
    expect(await run(() => cmdSandbox(['clenup']))).toBe(2);
    expectActionable(stderr);
    expect(stderr).toContain('Unknown sandbox subcommand: clenup');
    expect(stderr).toContain('Why: `ashlr sandbox` accepts list, diff, cleanup, gc.');
    expect(stderr).toContain('Did you mean `ashlr sandbox cleanup`?');
  });
});

describe('phm enroll errors', () => {
  it('tells a malformed registry apart from an unsafe one', async () => {
    policy.readEnrollmentRegistry.mockReturnValue({ state: 'degraded', reason: 'malformed-registry' });
    expect(await run(() => cmdEnroll(['list']))).toBe(1);
    expectActionable(stderr);
    expect(stderr).toContain('Enrollment registry is degraded (malformed-registry)');
    expect(stderr).toContain('autonomous work is refused for every repo');
    expect(stderr).toContain('~/.ashlr/enrollment.json');
    expect(stderr).toContain('`ashlr enroll list`');

    policy.readEnrollmentRegistry.mockReturnValue({ state: 'degraded', reason: 'unsafe-ashlr-directory' });
    expect(await run(() => cmdEnroll(['list']))).toBe(1);
    expectActionable(stderr);
    expect(stderr).toContain('failed a safety check');
    expect(stderr).toContain('`ls -la ~/.ashlr`');
  });

  it('treats an interrupted registry write as retryable', async () => {
    policy.readEnrollmentRegistry.mockReturnValue({ state: 'degraded', reason: 'registry-transaction-incomplete' });
    expect(await run(() => cmdEnroll(['list']))).toBe(1);
    expectActionable(stderr);
    expect(stderr).toContain('Fix: Wait a few seconds and run the same command again');
  });

  it('add without a repo shows the usage and the one-line fix', async () => {
    expect(await run(() => cmdEnroll(['add']))).toBe(2);
    expectActionable(stderr);
    expect(stderr).toContain('Usage: ashlr enroll add <repo>');
    expect(stderr).toContain('Fix: From inside the repository run `ashlr enroll add .`');
    expect(policy.enroll).not.toHaveBeenCalled();
  });

  it('blames the path, not policy storage, when the repo does not exist', async () => {
    policy.readEnrollmentRegistry.mockReturnValue({ state: 'ready', repos: [], reason: 'healthy' });
    policy.enroll.mockReturnValue({ ok: false, changed: false, quiesced: false, reason: 'invalid-enrollment-path' });
    expect(await run(() => cmdEnroll(['add', '/no/such/repo']))).toBe(1);
    expectActionable(stderr);
    expect(stderr).toContain('Enrollment refused: /no/such/repo is not a folder Phantom can enroll');
    expect(stderr).toContain('Why: the path does not exist or could not be resolved.');
    expect(stderr).toContain('`ashlr enroll add .`');
    expect(stderr).not.toMatch(/degraded|operator repair/);
    expect(stdout).toBe('');
  });

  it('carries the same guidance in the --json error', async () => {
    policy.readEnrollmentRegistry.mockReturnValue({ state: 'ready', repos: [], reason: 'healthy' });
    policy.enroll.mockReturnValue({ ok: false, changed: false, quiesced: false, reason: 'enrollment-capacity-exceeded' });
    expect(await run(() => cmdEnroll(['add', '/repos/app', '--json']))).toBe(1);
    const body = JSON.parse(stdout) as { ok: boolean; repo: string; error: string };
    expect(body).toMatchObject({ ok: false, repo: '/repos/app' });
    expect(body.error).toContain('the enrollment registry is full or the path is too long');
    expect(body.error).toContain('Fix: See what is enrolled with `ashlr enroll list`');
    expect(stderr).toBe('');
  });

  it('explains unsafe storage and a busy fence differently', async () => {
    policy.unenroll.mockReturnValue({ ok: false, changed: false, quiesced: true, reason: 'unsafe-enrollment-registry' });
    expect(await run(() => cmdEnroll(['remove', '/repos/app']))).toBe(1);
    expectActionable(stderr);
    expect(stderr).toContain('Unenrollment refused: unsafe policy storage (unsafe-enrollment-registry); nothing was changed.');
    expect(stderr).toContain('`ls -la ~/.ashlr`');

    policy.setKill.mockReturnValue({ ok: false, changed: false, quiesced: false, reason: 'outward mutation fence unavailable' });
    expect(await run(() => cmdEnroll(['kill', 'on']))).toBe(1);
    expectActionable(stderr);
    expect(stderr).toContain('Kill switch pause is busy and has not quiesced');
    expect(stderr).toContain('Why: Phantom could not take its change lock');
    expect(stderr).toContain('Fix: Wait a few seconds, then run `ashlr enroll kill on` again; if it repeats, run `ashlr doctor`.');
    expect(stderr).not.toContain('ls -la');
  });

  it('remove and kill usage errors name the missing argument', async () => {
    expect(await run(() => cmdEnroll(['remove']))).toBe(2);
    expectActionable(stderr);
    expect(stderr).toContain('Usage: ashlr enroll remove <repo>');
    expect(stderr).toContain('Copy the path from `ashlr enroll list`');

    expect(await run(() => cmdEnroll(['kill', 'maybe']))).toBe(2);
    expectActionable(stderr);
    expect(stderr).toContain('Usage: ashlr enroll kill on|off');
    expect(stderr).toContain('Why: "maybe" is not a kill switch state.');
    expect(stderr).toContain('`ashlr enroll kill on`');
    expect(policy.unenroll).not.toHaveBeenCalled();
    expect(policy.setKill).not.toHaveBeenCalled();
  });

  it('wraps an unexpected failure with what was being done', async () => {
    const boom = new Error('audit log is not writable');
    boom.stack = 'Error: audit log is not writable\n    at enroll (policy.js:1:1)';
    policy.readEnrollmentRegistry.mockReturnValue({ state: 'ready', repos: [], reason: 'healthy' });
    policy.enroll.mockImplementation(() => { throw boom; });
    expect(await run(() => cmdEnroll(['add', '/repos/app']))).toBe(1);
    expect(stderr).toContain('error: Could not enroll /repos/app: audit log is not writable');
    expect(stderr).toContain('Fix: Check the result with `ashlr enroll list`, then run `ashlr doctor`.');
    expect(stderr).not.toContain('policy.js');
  });

  it('suggests the nearest subcommand, or the usage when nothing is close', async () => {
    expect(await run(() => cmdEnroll(['remov']))).toBe(2);
    expectActionable(stderr);
    expect(stderr).toContain('Did you mean `ashlr enroll remove`?');

    expect(await run(() => cmdEnroll(['frobnicate']))).toBe(2);
    expectActionable(stderr);
    expect(stderr).toContain('Unknown enroll subcommand: frobnicate');
    expect(stderr).not.toContain('Did you mean');
    expect(stderr).toContain('`ashlr enroll --help`');
  });
});

describe('when the sandbox core cannot be loaded', () => {
  afterEach(() => {
    vi.doUnmock('../src/core/sandbox/worktree.js');
    vi.resetModules();
  });

  it('names the cause and the reinstall command instead of "module not yet built"', async () => {
    vi.resetModules();
    vi.doMock('../src/core/sandbox/worktree.js', () => {
      throw new Error("Cannot find package 'tar'");
    });
    const fresh = await import('../src/cli/sandbox.js');
    expect(await run(() => fresh.cmdSandbox(['list']))).toBe(1);
    // Vitest wraps a throwing factory, so only require that some cause follows.
    expect(stderr).toMatch(/^error: `ashlr sandbox list` could not load the sandbox module: \S/);
    expect(stderr).toContain('Fix: Reinstall with `npm i -g @ashlr/phantom`');
    expect(stderr).not.toContain('not yet built');
    expect(stderr).not.toMatch(/^\s+at /m);
  });
});
