/** Stubbed version output only. No real vendor process, credential or network access. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { runVerifySubprocessAsync, type VerifySubprocessResult } from '../src/core/run/verify-commands.js';
import { assessPoolCliVersion, claudeAutoCompactWindowEnv, claudeRetryWatchdogEnv,
  CLAUDE_AUTO_COMPACT_WINDOW_LARGE_JOB_TOKENS, CLAUDE_AUTO_COMPACT_WINDOW_SHORT_JOB_TOKENS,
  CLAUDE_RETRY_WATCHDOG_MIN_VERSION, CLAUDE_WATCHDOG_RECHECK_MAX_MS,
  nearestResetWindowMs, POOL_CLI_MIN_VERSIONS, probePoolCliVersion } from '../src/core/resources/pool-cli-versions.js';

vi.mock('../src/core/run/verify-commands.js', () => ({ runVerifySubprocessAsync: vi.fn() }));
const runner = vi.mocked(runVerifySubprocessAsync);
const options = { cwd: '/owned', env: {}, timeoutMs: 30_000 };
function result(stdout: string, patch: Partial<VerifySubprocessResult> = {}): VerifySubprocessResult {
  return { stdout, stderr: '', exitCode: 0, timedOut: false, cancelled: false, signal: null, ...patch };
}
beforeEach(() => { runner.mockReset(); });

describe('shared pool CLI security manifest', () => {
  it('declares both immutable floors', () => {
    expect(POOL_CLI_MIN_VERSIONS).toEqual({ claude: { label: 'Claude Code', minimum: '2.1.311' },
      codex: { label: 'Codex', minimum: '0.164.0' } });
    expect(Object.isFrozen(POOL_CLI_MIN_VERSIONS)).toBe(true);
    expect(Object.isFrozen(POOL_CLI_MIN_VERSIONS.claude)).toBe(true);
  });
  it.each([
    ['claude', '2.1.308 (Claude Code)', 'outdated'],
    ['claude', '2.1.310 (Claude Code)', 'outdated'],
    ['claude', '2.1.311 (Claude Code)', 'supported'],
    ['claude', '2.1.312 (Claude Code)', 'supported'],
    ['claude', '2.2.0 (Claude Code)', 'supported'],
    ['claude', '2.1.99 (Claude Code)', 'outdated'],
    ['claude', '2.1.311-rc.1 (Claude Code)', 'outdated'],
    ['claude', '2.1.311--candidate (Claude Code)', 'outdated'],
    ['claude', '2.1.311+build.1 (Claude Code)', 'supported'],
    ['codex', 'codex-cli 0.163.0', 'outdated'],
    ['codex', 'codex-cli 0.164.0', 'supported'],
    ['codex', 'codex-cli 0.165.0', 'supported'],
    ['codex', 'codex-cli 0.164.0-alpha.1', 'outdated'],
    ['codex', 'codex-cli 0.164.0+build.1', 'supported'],
  ] as const)('compares %s output %s as %s', (provider, output, status) => {
    expect(assessPoolCliVersion(provider, output).status).toBe(status);
  });
  it.each(['', 'PRIVATE_DIAGNOSTIC', '2.1.311', '2.1.311 (Other Client)',
    '2.1.311 (Claude Code)\nPRIVATE_DIAGNOSTIC', '02.1.311 (Claude Code)', '9999999.0.0 (Claude Code)',
    '\u001b[32m2.1.311 (Claude Code)', '2.1.311-rc..1 (Claude Code)',
    'codex-cli 0.164.0'])('never guesses or echoes unknown output %#', output => {
    expect(assessPoolCliVersion('claude', output)).toEqual({ status: 'unknown', version: null });
  });
  it('probes the exact wrapper prefix with a bounded no-input invocation', async () => {
    runner.mockResolvedValue(result('2.1.311 (Claude Code)\r\n'));
    expect(await probePoolCliVersion('claude', ['/node', '/private/launcher.mjs', '--owner'], options))
      .toEqual({ status: 'supported', version: '2.1.311' });
    expect(runner).toHaveBeenCalledExactlyOnceWith(['/node', '/private/launcher.mjs', '--owner', '--version'],
      { ...options, timeoutMs: 5_000, maxOutputChars: 4_096 });
  });
  it.each([{ exitCode: 1 }, { error: 'PRIVATE_DIAGNOSTIC' },
    { signal: 'SIGTERM' as const }, { outputTruncated: true as const }])('withholds evidence on process failure %#', async patch => {
    runner.mockResolvedValue(result('2.1.311 (Claude Code)', patch));
    expect(await probePoolCliVersion('claude', ['/wrapper'], options)).toEqual({ status: 'unknown', version: null });
  });
  it('contains thrown diagnostics', async () => {
    runner.mockRejectedValue(new Error('PRIVATE_DIAGNOSTIC'));
    expect(await probePoolCliVersion('claude', ['/wrapper'], options)).toEqual({ status: 'unknown', version: null });
  });
  it.each([
    [{ timedOut: true }, 'timed-out'], [{ cancelled: true }, 'cancelled'],
    [{ error: 'termination authority lost: PRIVATE_DIAGNOSTIC', cancelled: true }, 'termination-uncertain'],
    [{ error: 'termination deadline elapsed with process-group exit unconfirmed', timedOut: true }, 'termination-uncertain'],
  ] as const)('preserves bounded subprocess settlement %#', async (patch, failure) => {
    runner.mockResolvedValue(result('2.1.311 (Claude Code)', patch));
    expect(await probePoolCliVersion('claude', ['/wrapper'], options)).toEqual({ status: 'unknown', version: null, failure });
  });
  it('does not start a cancelled or empty command', async () => {
    const controller = new AbortController(); controller.abort();
    expect(await probePoolCliVersion('claude', ['/wrapper'], { ...options, signal: controller.signal }))
      .toEqual({ status: 'unknown', version: null });
    expect(await probePoolCliVersion('codex', [], options)).toEqual({ status: 'unknown', version: null });
    expect(runner).not.toHaveBeenCalled();
  });
});

describe('gated claude retry-watchdog env', () => {
  it('requires Claude Code 2.1.311, matching the admission floor', () => {
    expect(CLAUDE_RETRY_WATCHDOG_MIN_VERSION).toBe('2.1.311');
    expect(POOL_CLI_MIN_VERSIONS.claude.minimum).toBe(CLAUDE_RETRY_WATCHDOG_MIN_VERSION);
  });
  it.each(['2.1.311', '2.1.312', '2.2.0', '2.1.311+build.1'])(
    'sets only the two bounded usage-limit controls on %s', (version) => {
      expect(claudeRetryWatchdogEnv(version, 600_000)).toEqual({
        CLAUDE_CODE_RETRY_WATCHDOG_MAX_USAGE_LIMIT_WAIT_MS: '600000',
        CLAUDE_CODE_RETRY_WATCHDOG_USAGE_LIMIT_RECHECK_MS: '60000' });
    });
  it.each([null, '2.1.309', '2.1.310', '2.1.311-rc.1', 'PRIVATE_VERSION'])(
    'sets nothing below the floor or unverifiable: %s', (version) => {
      expect(claudeRetryWatchdogEnv(version, 600_000)).toEqual({});
    });
  it.each([0, -1, 0.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1, '60000' as unknown as number])(
    'sets nothing for an unusable wait bound %s', (waitMs) => {
      expect(claudeRetryWatchdogEnv('2.1.311', waitMs)).toEqual({});
    });
  it('floors the recheck at 1 ms and caps it at the documented maximum', () => {
    expect(claudeRetryWatchdogEnv('2.1.311', 5).CLAUDE_CODE_RETRY_WATCHDOG_USAGE_LIMIT_RECHECK_MS).toBe('1');
    expect(claudeRetryWatchdogEnv('2.1.311', 86_400_000).CLAUDE_CODE_RETRY_WATCHDOG_USAGE_LIMIT_RECHECK_MS)
      .toBe(String(CLAUDE_WATCHDOG_RECHECK_MAX_MS));
  });
  it('finds the soonest future reset only', () => {
    const now = Date.parse('2026-10-27T12:00:00.000Z');
    const at = (delta: number) => new Date(now + delta).toISOString();
    expect(nearestResetWindowMs([], now)).toBeNull();
    expect(nearestResetWindowMs([{ resetsAt: null }], now)).toBeNull();
    expect(nearestResetWindowMs([{ resetsAt: at(-1_000) }, { resetsAt: 'garbage' }, { resetsAt: at(20_000) }, { resetsAt: at(50_000) }], now))
      .toBe(20_000);
  });
});

describe('gated claude auto-compact env', () => {
  it.each([
    [2 * 1024, 0, CLAUDE_AUTO_COMPACT_WINDOW_SHORT_JOB_TOKENS],
    [20 * 1024, 0, CLAUDE_AUTO_COMPACT_WINDOW_LARGE_JOB_TOKENS],
    [2 * 1024, 5 * 1024, CLAUDE_AUTO_COMPACT_WINDOW_LARGE_JOB_TOKENS],
  ] as const)('sizes the window from prompt=%s memory=%s', (promptBytes, memoryBytes, expected) => {
    expect(claudeAutoCompactWindowEnv({ cliVersion: '2.1.311', promptBytes, memoryBytes }))
      .toEqual({ CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(expected) });
  });
  it.each([
    { cliVersion: null, promptBytes: 20 * 1024, memoryBytes: 0 },
    { cliVersion: '2.1.310', promptBytes: 20 * 1024, memoryBytes: 0 },
    { cliVersion: '2.1.311-rc.1', promptBytes: 20 * 1024, memoryBytes: 0 },
    { cliVersion: '2.1.311', promptBytes: 0, memoryBytes: 0 },
    { cliVersion: '2.1.311', promptBytes: Number.NaN, memoryBytes: 0 },
    { cliVersion: '2.1.311', promptBytes: 10, memoryBytes: -1 },
  ])('sets nothing for unsupported versions or unusable sizes %#', (input) => {
    expect(claudeAutoCompactWindowEnv(input)).toEqual({});
  });
});
