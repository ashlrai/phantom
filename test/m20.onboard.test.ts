/**
 * M20 onboard tests — hermetic, tmp HOME, mocked fs + child_process.
 *
 * Covers onboard():
 *   - Idempotent: second run no-ops the ensures (no double-writes)
 *   - NON-TTY-safe: no prompt / hang (readline never constructed)
 *   - Creates config when missing
 *   - Does NOT wire editors without opts.wire
 *   - Wires editors only when opts.wire === true
 *   - NEVER downloads a model (no execFile/spawn with 'pull')
 *   - Computes ready + nextSteps correctly
 *   - Returns correct OnboardStep names and status values
 *   - Never throws — degrades to 'manual' on error
 *
 * FIX-SAFETY assertions:
 *   - NO_AUTO_DOWNLOAD: no execFile/spawn call ever includes 'pull'
 *   - NO_SECRETS: no secret values in any step.detail
 *   - NON_TTY_SAFE: readline createInterface is never called
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readlinkSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { onboard, stepSymlink } from '../src/core/onboard.js';

// ---------------------------------------------------------------------------
// Hermetic HOME — redirect all home-relative paths to a tmp dir
// ---------------------------------------------------------------------------

let tmpHome: string;
const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;

beforeEach(() => {
  tmpHome = mkdtempSync(join(tmpdir(), 'ashlr-m20-onboard-'));
  vi.stubEnv('HOME', tmpHome);
  vi.stubEnv('USERPROFILE', tmpHome); // Windows compat
  // Isolate PATH so a globally installed `phm`/`ashlr` on the host machine
  // cannot short-circuit the symlink step; tests needing PATH stub it explicitly.
  vi.stubEnv('PATH', '');
  mockFetch.mockReset();
  mockExecFileSync.mockReset();
  vi.stubGlobal('fetch', mockFetch);
});

afterEach(() => {
  Object.defineProperty(process, 'platform', originalPlatform);
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  try { rmSync(tmpHome, { recursive: true, force: true }); } catch { /* ignore */ }
});

describe('onboard CLI installation across operating systems', () => {
  it.each(['darwin', 'linux', 'win32'])('%s recognizes an npm CLI already on PATH', async (platform) => {
    const bin = join(tmpHome, 'npm bin with spaces');
    mkdirSync(bin);
    writeFileSync(join(bin, platform === 'win32' ? 'phm.cmd' : 'phm'), 'fixture', { mode: 0o700 });
    Object.defineProperty(process, 'platform', { ...originalPlatform, value: platform });
    vi.stubEnv('PATH', bin);
    expect(await stepSymlink()).toMatchObject({ name: 'symlink', status: 'ok', detail: expect.stringContaining('CLI present on PATH') });
    expect(existsSync(join(tmpHome, '.local'))).toBe(false);
  });

  it('Windows gives npm guidance without creating a symlink', async () => {
    Object.defineProperty(process, 'platform', { ...originalPlatform, value: 'win32' });
    vi.stubEnv('PATH', '');
    const result = await stepSymlink();
    expect(result).toMatchObject({ name: 'symlink', status: 'manual' });
    expect(result.detail).toContain('npm install -g @ashlr/phantom');
    expect(result.detail).toContain('PowerShell');
    expect(existsSync(join(tmpHome, '.local'))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Mock child_process — capture all spawn/execFile calls for NO_AUTO_PULL
// ---------------------------------------------------------------------------

const mockExecFile = vi.fn((...args: unknown[]) => {
  const callback = args.at(-1);
  if (typeof callback === 'function') queueMicrotask(() => callback(new Error('ENOENT'), '', ''));
  return { stdin: null };
});
const mockExecFileSync = vi.fn();
const mockSpawnSync = vi.fn((..._args: unknown[]) => ({ status: 1, stdout: '', stderr: '' }));
const mockSpawn = vi.fn((..._args: unknown[]) => {
  const child = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(), stderr: new PassThrough(),
    stdin: null, pid: undefined, unref: vi.fn(),
  });
  // Match a missing executable: asynchronous error followed by close.
  queueMicrotask(() => {
    const error = Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' });
    if (child.listenerCount('error') > 0) child.emit('error', error);
    child.emit('close', -1, null);
  });
  return child;
});

vi.mock('node:child_process', () => ({
  execFile: (...args: unknown[]) => mockExecFile(...args),
  execFileSync: (...args: unknown[]) => mockExecFileSync(...args),
  spawnSync: (...args: unknown[]) => mockSpawnSync(...args),
  spawn: (...args: unknown[]) => mockSpawn(...args),
}));

// ---------------------------------------------------------------------------
// Mock readline — if readline createInterface is called, that's a TTY hazard
// ---------------------------------------------------------------------------

const mockCreateInterface = vi.fn((..._args: unknown[]) => ({
  question: vi.fn(),
  close: vi.fn(),
}));

vi.mock('node:readline', () => ({
  createInterface: (...args: unknown[]) => mockCreateInterface(...args),
}));

// ---------------------------------------------------------------------------
// Mock fetch — installed per test in beforeEach and restored in afterEach.
const mockFetch = vi.fn();

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeConfig() {
  return {
    version: 1 as const,
    roots: [],
    editor: 'vscode' as const,
    staleDays: 30,
    categories: {},
    tidyRules: [],
    keepers: [],
    models: {
      lmstudio: 'http://localhost:1234',
      ollama: 'http://localhost:11434',
      providerChain: ['ollama', 'lmstudio'] as string[],
    },
    telemetry: {},
    tools: {},
  };
}

/** Collect all string args from execFile/spawn mock calls. */
function allSpawnedArgs(): string[] {
  const allCalls = [
    ...mockExecFile.mock.calls,
    ...mockSpawn.mock.calls,
    ...mockExecFileSync.mock.calls,
    ...mockSpawnSync.mock.calls,
  ];
  return allCalls
    .flat(Infinity)
    .filter((a): a is string => typeof a === 'string');
}

// ---------------------------------------------------------------------------
// Basic shape + NON-TTY-safe
// ---------------------------------------------------------------------------

describe('onboard — basic shape', () => {
  it('returns an OnboardResult with steps, ready, nextSteps', async () => {
    mockFetch.mockRejectedValue(new Error('offline'));
    mockExecFileSync.mockImplementation(() => { throw new Error('not found'); });

    const cfg = makeConfig();
    const result = await onboard(cfg, { wire: false, yes: false });

    expect(result).toBeDefined();
    expect(Array.isArray(result.steps)).toBe(true);
    expect(typeof result.ready).toBe('boolean');
    expect(Array.isArray(result.nextSteps)).toBe(true);
  });

  it('nextSteps always contains the try: ashlr run / ashlr swarm / ashlr tui line', async () => {
    mockFetch.mockRejectedValue(new Error('offline'));
    const result = await onboard(makeConfig(), { wire: false, yes: false });

    const combined = result.nextSteps.join('\n');
    expect(combined).toMatch(/ashlr run/);
    expect(combined).toMatch(/ashlr swarm/);
    expect(combined).toMatch(/ashlr tui/);
  });

  it('symlink step links both phm and ashlr into ~/.local/bin', async () => {
    mockFetch.mockRejectedValue(new Error('offline'));
    const result = await onboard(makeConfig(), { wire: false, yes: false });

    const symlinkStep = result.steps.find((s) => s.name === 'symlink');
    expect(symlinkStep).toBeDefined();
    expect(symlinkStep!.status).toBe('ok');

    const localBin = join(tmpHome, '.local', 'bin');
    for (const name of ['phm', 'ashlr']) {
      const dest = join(localBin, name);
      expect(existsSync(dest)).toBe(true);
      expect(lstatSync(dest).isSymbolicLink()).toBe(true);
      expect(readlinkSync(dest).endsWith(join('bin', 'ashlr'))).toBe(true);
    }
  });

  it('step names include config, models, editors, symlink, genome', async () => {
    mockFetch.mockRejectedValue(new Error('offline'));
    const result = await onboard(makeConfig(), { wire: false, yes: false });

    const names = result.steps.map((s) => s.name);
    expect(names).toContain('config');
    expect(names).toContain('models');
    expect(names).toContain('editors');
    expect(names).toContain('symlink');
    expect(names).toContain('genome');
  });

  it('each step has name, status, detail fields', async () => {
    mockFetch.mockRejectedValue(new Error('offline'));
    const result = await onboard(makeConfig(), { wire: false, yes: false });

    for (const step of result.steps) {
      expect(typeof step.name).toBe('string');
      expect(step.name.length).toBeGreaterThan(0);
      expect(['ok', 'wired', 'detected', 'skipped', 'manual']).toContain(step.status);
      expect(typeof step.detail).toBe('string');
    }
  });
});

// ---------------------------------------------------------------------------
// NON-TTY-safe guarantee
// ---------------------------------------------------------------------------

describe('onboard — NON-TTY-safe (no prompt/hang)', () => {
  it('never calls readline.createInterface', async () => {
    mockFetch.mockRejectedValue(new Error('offline'));
    await onboard(makeConfig(), { wire: false, yes: false });
    expect(mockCreateInterface).not.toHaveBeenCalled();
  });

  it('does not hang — completes synchronously within the test timeout', async () => {
    // If this test times out, onboard is not NON-TTY-safe
    mockFetch.mockRejectedValue(new Error('offline'));
    const result = await onboard(makeConfig(), { wire: false, yes: true });
    expect(result).toBeDefined();
  });

  it('completes when opts.yes = false (defaults are safe)', async () => {
    mockFetch.mockRejectedValue(new Error('offline'));
    const result = await onboard(makeConfig(), { wire: false, yes: false });
    expect(result).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// Config ensure — creates when missing
// ---------------------------------------------------------------------------

describe('onboard — config step', () => {
  it('config step status is ok', async () => {
    mockFetch.mockRejectedValue(new Error('offline'));
    const result = await onboard(makeConfig(), { wire: false, yes: false });

    const configStep = result.steps.find((s) => s.name === 'config');
    expect(configStep).toBeDefined();
    expect(configStep!.status).toBe('ok');
  });

  it('idempotent — running twice does not throw', async () => {
    mockFetch.mockRejectedValue(new Error('offline'));
    const cfg = makeConfig();

    const r1 = await onboard(cfg, { wire: false, yes: false });
    const r2 = await onboard(cfg, { wire: false, yes: false });

    // Both runs should succeed
    expect(r1.steps.find((s) => s.name === 'config')?.status).toBe('ok');
    expect(r2.steps.find((s) => s.name === 'config')?.status).toBe('ok');
  });
});

// ---------------------------------------------------------------------------
// Models step — detect+report only; NEVER auto-download
// ---------------------------------------------------------------------------

describe('onboard — models step (NO_AUTO_DOWNLOAD)', () => {
  it('models step is present', async () => {
    mockFetch.mockRejectedValue(new Error('offline'));
    const result = await onboard(makeConfig(), { wire: false, yes: false });

    const modelsStep = result.steps.find((s) => s.name === 'models');
    expect(modelsStep).toBeDefined();
  });

  it('models step is manual when no local models found (guides user to pull explicitly)', async () => {
    // Both providers down
    mockFetch.mockRejectedValue(new Error('connection refused'));
    mockExecFileSync.mockImplementation(() => { throw new Error('not found'); });

    const result = await onboard(makeConfig(), { wire: false, yes: false });

    const modelsStep = result.steps.find((s) => s.name === 'models');
    expect(modelsStep).toBeDefined();
    // When no models found: should be 'manual' (user must pull explicitly)
    expect(modelsStep!.status).toBe('manual');
    // No runtime installed: a bare pull command would be a dead end, so lead with the install.
    expect(modelsStep!.detail).toContain('Install Ollama');
    expect(result.nextSteps.some((line) => line.startsWith('For local runs, install Ollama'))).toBe(true);
    expect(result.nextSteps.some((line) => line.startsWith('Pull a local model'))).toBe(false);
  });

  it('CRITICAL — NO_AUTO_DOWNLOAD: onboard never invokes execFile/spawn with "pull"', async () => {
    mockFetch.mockRejectedValue(new Error('offline'));

    vi.clearAllMocks();
    await onboard(makeConfig(), { wire: false, yes: true });

    const spawnedArgs = allSpawnedArgs();
    const hasPull = spawnedArgs.some(
      (a) => a.toLowerCase() === 'pull' || a.toLowerCase().includes('ollama pull'),
    );
    expect(hasPull).toBe(false);
  });

  it('NO_AUTO_DOWNLOAD: onboard with --wire never invokes pull either', async () => {
    mockFetch.mockRejectedValue(new Error('offline'));

    vi.clearAllMocks();
    await onboard(makeConfig(), { wire: true, yes: true });

    const spawnedArgs = allSpawnedArgs();
    const hasPull = spawnedArgs.some(
      (a) => a.toLowerCase() === 'pull' || a.toLowerCase().includes('ollama pull'),
    );
    expect(hasPull).toBe(false);
  });

  it('models step is detected when Ollama is up and returns models', async () => {
    mockFetch.mockImplementation((url: string) => {
      if (String(url).includes('11434')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: async () => ({
            models: [{ name: 'llama3:8b', size: 4_700_000_000, modified_at: '2024-01-01' }],
          }),
          text: async () => '',
        });
      }
      return Promise.reject(new Error('lmstudio down'));
    });
    mockExecFileSync.mockReturnValue('/usr/local/bin/ollama\n');

    const result = await onboard(makeConfig(), { wire: false, yes: false });

    const modelsStep = result.steps.find((s) => s.name === 'models');
    expect(modelsStep).toBeDefined();
    // When models found: status should be 'detected'
    expect(modelsStep!.status).toBe('detected');
  });
});

// ---------------------------------------------------------------------------
// Editors step — no wire without --wire; wire only with --wire
// ---------------------------------------------------------------------------

describe('onboard — editors step', () => {
  it('editors step is present', async () => {
    mockFetch.mockRejectedValue(new Error('offline'));
    const result = await onboard(makeConfig(), { wire: false, yes: false });

    const editorsStep = result.steps.find((s) => s.name === 'editors');
    expect(editorsStep).toBeDefined();
  });

  it('editors step is not "wired" without opts.wire (detect only)', async () => {
    mockFetch.mockRejectedValue(new Error('offline'));
    const result = await onboard(makeConfig(), { wire: false, yes: false });

    const editorsStep = result.steps.find((s) => s.name === 'editors');
    expect(editorsStep).toBeDefined();
    expect(editorsStep!.status).not.toBe('wired');
  });

  it('editors step may be wired when opts.wire === true and an editor is detected', async () => {
    mockFetch.mockRejectedValue(new Error('offline'));

    // Run with wire:true — should not throw regardless of whether an editor is present
    const result = await onboard(makeConfig(), { wire: true, yes: true });

    const editorsStep = result.steps.find((s) => s.name === 'editors');
    expect(editorsStep).toBeDefined();
    // Status is either 'wired' (editor found + wired) or 'detected'/'skipped'/'manual'
    expect(['ok', 'wired', 'detected', 'skipped', 'manual']).toContain(editorsStep!.status);
  });
});

// ---------------------------------------------------------------------------
// Genome step — mkdir only, no content seeded
// ---------------------------------------------------------------------------

describe('onboard — genome step', () => {
  it('genome step is present and ok', async () => {
    mockFetch.mockRejectedValue(new Error('offline'));
    const result = await onboard(makeConfig(), { wire: false, yes: false });

    const genomeStep = result.steps.find((s) => s.name === 'genome');
    expect(genomeStep).toBeDefined();
    expect(genomeStep!.status).toBe('ok');
  });

  it('genome step is idempotent — running twice stays ok', async () => {
    mockFetch.mockRejectedValue(new Error('offline'));
    const cfg = makeConfig();

    await onboard(cfg, { wire: false, yes: false });
    const r2 = await onboard(cfg, { wire: false, yes: false });

    const genomeStep = r2.steps.find((s) => s.name === 'genome');
    expect(genomeStep!.status).toBe('ok');
  });
});

// ---------------------------------------------------------------------------
// ready flag
// ---------------------------------------------------------------------------

describe('onboard — Phantom Secrets observations', () => {
  const metadata = (initialized: boolean, issue = 'config-missing') => JSON.stringify({
    schema_version: 1,
    initialized,
    inspection: 'metadata-only',
    managed_dotenv: { inspected: false },
    vault: { inspected: false },
    proxy: { lifecycle_lock: initialized ? 'missing' : 'not-inspected', listener_authenticated: false },
    issues: initialized ? [] : [issue],
  });

  it.each([
    ['configured', metadata(true), 0, 'ok', 'project configured'],
    ['missing configuration', metadata(false), 0, 'detected', 'project not configured'],
    ['legacy status', 'Phantom is initialized', 0, 'manual', 'metadata status unverified'],
    ['unavailable status', '', 2, 'manual', 'metadata status unverified'],
    ['invalid configuration', metadata(false, 'config-invalid'), 0, 'manual', 'metadata status unverified'],
    ['unreadable configuration', metadata(false, 'config-unreadable'), 0, 'manual', 'metadata status unverified'],
  ] as const)('distinguishes %s without vault or execution claims', async (_name, stdout, exit, status, detail) => {
    mockFetch.mockRejectedValue(new Error('offline'));
    const previous = mockSpawnSync.getMockImplementation()!;
    mockSpawnSync.mockImplementation((...args: unknown[]) => {
      if (args[0] !== 'phantom') return previous();
      const command = (args[1] as string[])[0];
      if (command === '--version') return { status: 0, stdout: 'phantom 0.7.9', stderr: '' };
      if (command === 'status') return { status: exit, stdout, stderr: 'SECRET_OBSERVATION_SENTINEL' };
      if (command === 'list') return { status: 0, stdout: '[]', stderr: '' };
      if (command === '--help') return { status: 0, stdout: 'Commands:\n  status\n  list\n  mcp\n  exec\n\nOptions:\n', stderr: '' };
      throw new Error('Unexpected Phantom command');
    });
    try {
        const result = await onboard(makeConfig(), { wire: false, yes: false });
      const observed = result.steps.find((step) => step.name === 'phantom');
      expect(observed?.status).toBe(status);
      expect(observed?.detail).toContain(detail);
      expect(observed?.detail).not.toContain('vault initialized');
      expect(observed?.detail).not.toContain('SECRET_OBSERVATION_SENTINEL');
      if (status === 'ok') expect(observed?.detail).toContain('vault readiness unverified');
      if (status === 'manual') {
        if (_name === 'invalid configuration' || _name === 'unreadable configuration') {
          expect(observed?.detail).toContain('Inspect existing project configuration and file access.');
          expect(observed?.detail).not.toContain('compatible CLI');
        } else {
          expect(observed?.detail).toContain('phantom-secrets/blob/main/docs/hub-status-contract.md');
        }
        expect(observed?.detail).not.toContain('phantom init');
      }
      for (const forbidden of ['reveal', 'env', 'unwrap', 'exec', 'start']) {
        expect(allSpawnedArgs()).not.toContain(forbidden);
      }
      expect(result.ready).toBe(true); // Optional Secrets observations do not alter onboarding gates.
    } finally {
      mockSpawnSync.mockImplementation(previous);
    }
  });

  it('points an absent Secrets CLI to its own installation instructions', async () => {
    mockFetch.mockRejectedValue(new Error('offline'));
    const previous = mockSpawnSync.getMockImplementation()!;
    mockSpawnSync.mockImplementation(() => ({ status: 1, stdout: '', stderr: '' }));
    try {
        const result = await onboard(makeConfig(), { wire: false, yes: false });
      const observed = result.steps.find((step) => step.name === 'phantom');
      expect(observed?.status).toBe('manual');
      expect(observed?.detail).toContain('https://github.com/ashlrai/phantom-secrets#installation');
      expect(observed?.detail).not.toContain('phantom.sh');
    } finally {
      mockSpawnSync.mockImplementation(previous);
    }
  });
});

describe('onboard — ready flag', () => {
  it('ready is a boolean', async () => {
    mockFetch.mockRejectedValue(new Error('offline'));
    const result = await onboard(makeConfig(), { wire: false, yes: false });
    expect(typeof result.ready).toBe('boolean');
  });

  it('ready is true after a clean onboard with config ensured', async () => {
    mockFetch.mockRejectedValue(new Error('offline'));
    const result = await onboard(makeConfig(), { wire: false, yes: false });
    // Config is ensured; doctor may warn but should not have a hard blocking fail
    // after a fresh onboard on a clean tmp HOME
    expect(result.ready).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Never throws — degrades gracefully
// ---------------------------------------------------------------------------

describe('onboard — never throws', () => {
  it('does not throw when all providers are down', async () => {
    mockFetch.mockRejectedValue(new Error('all down'));
    mockExecFileSync.mockImplementation(() => { throw new Error('not found'); });
    await expect(onboard(makeConfig(), { wire: false, yes: false })).resolves.toBeDefined();
  });

  it('does not throw when opts.wire is true but no editors are detected', async () => {
    mockFetch.mockRejectedValue(new Error('offline'));
    await expect(onboard(makeConfig(), { wire: true, yes: true })).resolves.toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// Idempotency — second run no-ops
// ---------------------------------------------------------------------------

describe('onboard — idempotency (second run no-ops ensures)', () => {
  it('calling onboard twice produces the same config step status', async () => {
    mockFetch.mockRejectedValue(new Error('offline'));
    const cfg = makeConfig();

    const r1 = await onboard(cfg, { wire: false, yes: false });
    const r2 = await onboard(cfg, { wire: false, yes: false });

    const s1 = r1.steps.find((s) => s.name === 'config')?.status;
    const s2 = r2.steps.find((s) => s.name === 'config')?.status;
    expect(s1).toBe('ok');
    expect(s2).toBe('ok');
  });

  it('calling onboard twice produces the same genome step status', async () => {
    mockFetch.mockRejectedValue(new Error('offline'));
    const cfg = makeConfig();

    const r1 = await onboard(cfg, { wire: false, yes: false });
    const r2 = await onboard(cfg, { wire: false, yes: false });

    expect(r1.steps.find((s) => s.name === 'genome')?.status).toBe('ok');
    expect(r2.steps.find((s) => s.name === 'genome')?.status).toBe('ok');
  });

  it('second run does not pull any models', async () => {
    mockFetch.mockRejectedValue(new Error('offline'));
    const cfg = makeConfig();

    await onboard(cfg, { wire: false, yes: false });

    vi.clearAllMocks();
    await onboard(cfg, { wire: false, yes: false });

    const spawnedArgs = allSpawnedArgs();
    const hasPull = spawnedArgs.some((a) => a.toLowerCase() === 'pull');
    expect(hasPull).toBe(false);
  });
});
