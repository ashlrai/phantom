/**
 * Tests for src/core/doctor.ts (M2)
 *
 * Stubs provider, Phantom, Locus, tool-registry and identity integrations.
 * Local Git/shim discovery and fixture filesystem checks remain real.
 * Asserts report composition, summary counts and failure conditions.
 */

import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import type { AshlrConfig, ProviderRegistry, PhantomStatus } from '../src/core/types.js';
import type { LocusProbeResult } from '../src/core/integrations/locus.js';
import {
  copyFileSync, existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync, rmSync,
} from 'node:fs';
import { dirname, join, delimiter } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';

// ---------------------------------------------------------------------------
// Mock phantom.ts, providers.ts, locus.ts BEFORE importing doctor.
// ---------------------------------------------------------------------------

function makePhantomStatus(overrides: Partial<PhantomStatus> = {}): PhantomStatus {
  const installed = overrides.installed ?? true;
  const initialized = overrides.initialized ?? true;
  const secretNames = overrides.secretNames ?? ['ANTHROPIC_API_KEY'];
  const known = ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GITHUB_TOKEN', 'ASHLR_PULSE_PAT', 'ASHLR_PULSE_TOKEN', 'NVIDIA_NIM_API_KEY'];
  const present = known.filter((name) => secretNames.includes(name));
  return {
    installed,
    version: overrides.version ?? (installed ? '0.6.0' : null),
    initialized,
    secretNames,
    capability: {
      valueMode: 'metadata-and-names-only',
      secretCount: secretNames.length,
      knownFleetSecrets: {
        names: known,
        present,
        missing: known.filter((name) => !secretNames.includes(name)),
        pulsePatPresent: present.includes('ASHLR_PULSE_PAT'),
        pulseTokenPresent: present.includes('ASHLR_PULSE_TOKEN'),
        pulseCredentialPresent: present.includes('ASHLR_PULSE_PAT') || present.includes('ASHLR_PULSE_TOKEN'),
      },
      modes: {
        metadataStatus: true,
        childEnvInjectionAvailable: false,
        mcpServerAvailable: installed,
        mutationRequiresHumanApproval: installed,
      },
      commands: {
        commandsKnown: installed,
        setupAvailable: installed,
        execAvailable: installed,
        mcpAvailable: installed,
        agentAvailable: false,
      },
    },
    ...(overrides.error ? { error: overrides.error } : {}),
  };
}

function makeLocusProbe(overrides: Partial<LocusProbeResult> = {}): LocusProbeResult {
  const available = overrides.available ?? true;
  const gateOk = overrides.gateOk ?? true;
  if (!available) {
    return {
      available: false,
      report: null,
      exitCode: 2,
      error: overrides.error ?? 'locus CLI not found on PATH',
      gateOk: false,
    };
  }
  if (overrides.report === null) {
    return {
      available: true,
      report: null,
      exitCode: overrides.exitCode ?? 2,
      error: overrides.error ?? 'empty agent report',
      gateOk: false,
    };
  }
  const report = overrides.report ?? {
    version: '1',
    ready: true,
    status: 'ready' as const,
    status_oneline: 'personal:personal',
    home: '/tmp/locus',
    pin: {
      pinned: true,
      alias: 'personal',
      tenant: 'personal',
      seal_ok: true,
      expired: false,
      frozen: false,
    },
    mcp_registered: { claude: true, cursor: false, codex: false },
    doctor: {},
    commands: { enter: 'locus enter', whoami: 'locus whoami' },
    required_servers: ['locus', 'phantom'],
    mcp_command: 'locus-mcp',
    exit_code: 0,
  };
  return {
    available: true,
    report,
    exitCode: overrides.exitCode ?? 0,
    gateOk,
    ...(overrides.error ? { error: overrides.error } : {}),
  };
}

let _phantomStatus: PhantomStatus = makePhantomStatus();
let _locusAvailable = true;
let _locusProbe: LocusProbeResult = makeLocusProbe();

let _providerRegistry: ProviderRegistry = {
  providers: [
    { id: 'lmstudio', url: 'http://localhost:1234/v1/models', up: true, models: ['model-a'] },
    { id: 'ollama',   url: 'http://localhost:11434/api/tags', up: true, models: ['llama3'] },
  ],
  activeProvider: 'lmstudio',
  chain: ['lmstudio', 'ollama'],
};

const privateStorageHarness = vi.hoisted(() => ({
  adapterHome: null as string | null,
  adapterAshlrHome: null as string | null,
}));

const externalReportProbes = vi.hoisted(() => ({
  tools: vi.fn(() => ({ tools: [], installedCount: 0 })),
  identity: vi.fn(() => ({ loggedIn: false, user: null, tier: null, team: null })),
}));

// These report-composition tests must not discover arbitrary host executables
// or query a real Phantom account. The Phantom-status mock below does not
// intercept identity.ts's independent CLI probes. Their lookup/parser contracts
// are covered by m3.tools-registry and m18.identity respectively.
vi.mock('../src/core/tools-registry.js', () => ({
  getToolsRegistry: externalReportProbes.tools,
}));

vi.mock('../src/core/integrations/identity.js', () => ({
  getIdentity: externalReportProbes.identity,
}));

// Keep Windows report tests focused on doctor semantics after one real ACL
// proof below; all other platforms and paths continue through production code.
vi.mock('../src/core/util/private-storage.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/util/private-storage.js')>();
  const { isAbsolute, relative, sep } = await import('node:path');
  const isWithin = (root: string, candidate: string): boolean => {
    const nested = relative(root, candidate);
    return nested === '' || (
      nested !== '..' && !nested.startsWith(`..${sep}`) && !isAbsolute(nested)
    );
  };

  return {
    ...actual,
    assurePrivateStoragePath: (
      ...args: Parameters<typeof actual.assurePrivateStoragePath>
    ) => {
      const [candidate, , mode, options] = args;
      const { adapterHome, adapterAshlrHome } = privateStorageHarness;
      const anchor = options?.anchorPath;
      if (
        process.platform === 'win32' &&
        adapterHome !== null &&
        adapterAshlrHome !== null &&
        anchor !== undefined &&
        isWithin(adapterAshlrHome, candidate) &&
        isWithin(adapterHome, anchor)
      ) {
        return {
          ok: true,
          reason: mode === 'inspect-owned' ? 'owned-safe-path' : 'exact-private-dacl',
        };
      }
      return actual.assurePrivateStoragePath(...args);
    },
  };
});

vi.mock('../src/core/phantom.js', () => ({
  phantomInstalled: () => _phantomStatus.installed,
  getPhantomStatus: () => _phantomStatus,
}));

vi.mock('../src/core/integrations/locus.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/integrations/locus.js')>();
  return {
    ...actual,
    locusAvailable: () => _locusAvailable,
    locusAgentReport: () => _locusProbe,
    locusAvailableAsync: async () => _locusAvailable,
    locusAgentReportAsync: async () => _locusProbe,
  };
});

vi.mock('../src/core/providers.js', () => ({
  probeEndpoint: vi.fn(),
  getProviderRegistry: async (_cfg: AshlrConfig) => _providerRegistry,
  resolveActiveProvider: async (_cfg: AshlrConfig) => _providerRegistry.activeProvider,
}));

// Import doctor AFTER mocks are registered.
import { runDoctor, checkLocus, checkLocusFirm } from '../src/core/doctor.js';
import { assurePrivateStoragePath } from '../src/core/util/private-storage.js';

// Loaded at collection time: runDoctor imports these probes lazily, so the
// file's first runDoctor case would otherwise transform their graphs cold
// inside its own 15s window. runDoctor still awaits the same modules, cached.
import '../src/core/plugins/registry.js';
import '../src/core/plugins/integrity.js';
import '../src/core/mcp-registry.js';
import '../src/core/observability/rollup.js';
import '../src/core/observability/governance.js';
import '../src/core/observability/telemetry-sink.js';
import '../src/core/genome/store.js';

// Doctor probes shell out even with provider and Phantom mocks. Windows CI can
// spend more than Vitest's 5s default in process startup across a single probe.
// Covered by the real-io lane's 60s default now — see scripts/realio-lane-membership.mjs.

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

let tmpHome: string;
const origHome = process.env.HOME;
const origUserProfile = process.env.USERPROFILE;
const origAshlrHome = process.env.ASHLR_HOME;
const origPath = process.env.PATH;
const origNodeVersion = Object.getOwnPropertyDescriptor(process, 'version')!;

function makeTmpHome(): string {
  return mkdtempSync(join(tmpdir(), 'ashlr-doctor-test-'));
}

function setFixtureHome(home: string): void {
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.ASHLR_HOME = join(home, '.ashlr');
}

function restoreFixtureHome(): void {
  if (origHome === undefined) delete process.env.HOME;
  else process.env.HOME = origHome;
  if (origUserProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = origUserProfile;
  if (origAshlrHome === undefined) delete process.env.ASHLR_HOME;
  else process.env.ASHLR_HOME = origAshlrHome;
}

/**
 * Make the "all healthy" scenario HERMETIC: checkAshlrInstalled shells out to
 * `which ashlr`, which legitimately fails on CI runners (ashlr is not globally
 * installed there). Install a fake `ashlr` shim in a tmp bin dir prepended to
 * PATH so the healthy-scenario tests do not depend on the host machine.
 */
function installAshlrShim(tmpH: string, command: 'ashlr' | 'phm' | 'phantom' = 'ashlr'): void {
  const binDir = join(tmpH, 'bin');
  mkdirSync(binDir, { recursive: true });
  if (process.platform === 'win32') {
    // `where ashlr` resolves names via PATHEXT, so the shim must be ashlr.cmd
    // (an extensionless `ashlr` file is invisible to `where`).
    writeFileSync(join(binDir, `${command}.cmd`), '@echo off\r\nexit /b 0\r\n');
  } else {
    const shim = join(binDir, command);
    writeFileSync(shim, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  }
  // Use the platform PATH separator (';' on win32, ':' elsewhere).
  process.env.PATH = `${binDir}${delimiter}${process.env.PATH ?? ''}`;
}

/** First match of `name` on the host PATH, resolved once per file. */
function locateHostCommand(name: string): string {
  const finder = process.platform === 'win32' ? 'where' : 'which';
  const located = spawnSync(finder, [name], { encoding: 'utf8', env: { ...process.env, PATH: origPath } });
  expect(located.status).toBe(0);
  return located.stdout.trim().split(/\r?\n/)[0]!;
}

let hostFinder: string;
let hostGit: string;

/**
 * Retain the real PATH locator and git but hide every other host executable.
 * runDoctor shells out to `where`/`which` three times and to `git` once. On a
 * hosted Windows runner every case on the full PATH took about 2.2s (91s for
 * this file, and the first case passed its 15s deadline), while the cases that
 * already used this PATH took 0.1s, and 11ms with PATH empty.
 */
function isolateCommandPath(): void {
  const binDir = join(tmpHome, 'bin');
  mkdirSync(binDir, { recursive: true });
  if (process.platform === 'win32') {
    copyFileSync(hostFinder, join(binDir, 'where.exe'));
    // Git for Windows' launcher resolves its runtime relative to itself, so it
    // stays in its own directory, which holds only Git's own executables.
    process.env.PATH = `${binDir}${delimiter}${dirname(hostGit)}`;
    return;
  }
  // Keep the platform binaries in place; copied macOS system executables can
  // be killed by code-signing enforcement outside their original location.
  for (const [target, name] of [[hostFinder, 'which'], [hostGit, 'git']] as const) {
    if (!existsSync(join(binDir, name))) symlinkSync(target, join(binDir, name));
  }
  process.env.PATH = binDir;
}

function makeConfig(tmpH: string): AshlrConfig {
  const ashlrDir = join(tmpH, '.ashlr');
  mkdirSync(ashlrDir, { recursive: true });
  writeFileSync(
    join(ashlrDir, 'config.json'),
    JSON.stringify({
      version: 1,
      roots: [join(tmpH, 'Desktop')],
      editor: 'cursor',
      staleDays: 30,
      categories: {},
      tidyRules: [],
      keepers: [],
      models: {
        lmstudio: 'http://localhost:1234',
        ollama: 'http://localhost:11434',
        providerChain: ['lmstudio', 'ollama'],
      },
      telemetry: {},
      tools: {},
    }, null, 2),
  );
  return {
    version: 1,
    roots: [join(tmpH, 'Desktop')],
    editor: 'cursor',
    staleDays: 30,
    categories: {},
    tidyRules: [],
    keepers: [],
    models: {
      lmstudio: 'http://localhost:1234',
      ollama: 'http://localhost:11434',
      providerChain: ['lmstudio', 'ollama'],
    },
    telemetry: {},
    tools: {},
  };
}

beforeAll(() => {
  hostFinder = locateHostCommand(process.platform === 'win32' ? 'where' : 'which');
  hostGit = locateHostCommand('git');
  if (process.platform !== 'win32') return;

  const proofHome = makeTmpHome();
  const proofAshlrHome = join(proofHome, '.ashlr');
  mkdirSync(proofAshlrHome, { recursive: true });
  setFixtureHome(proofHome);
  try {
    const proof = assurePrivateStoragePath(
      proofAshlrHome,
      'directory',
      'secure-created',
      { anchorPath: proofHome },
    );
    expect(proof).toEqual({ ok: true, reason: 'exact-private-dacl' });
  } finally {
    rmSync(proofHome, { recursive: true, force: true });
    restoreFixtureHome();
  }
});

beforeEach(() => {
  externalReportProbes.tools.mockClear();
  externalReportProbes.identity.mockClear();
  tmpHome = makeTmpHome();
  setFixtureHome(tmpHome);
  privateStorageHarness.adapterHome = tmpHome;
  privateStorageHarness.adapterAshlrHome = join(tmpHome, '.ashlr');
  installAshlrShim(tmpHome);
  isolateCommandPath();

  // Reset to healthy defaults before each test.
  _phantomStatus = makePhantomStatus();
  _locusAvailable = true;
  _locusProbe = makeLocusProbe();

  _providerRegistry = {
    providers: [
      { id: 'lmstudio', url: 'http://localhost:1234/v1/models', up: true, models: ['model-a'] },
      { id: 'ollama',   url: 'http://localhost:11434/api/tags', up: true, models: ['llama3'] },
    ],
    activeProvider: 'lmstudio',
    chain: ['lmstudio', 'ollama'],
  };
});

afterEach(() => {
  Object.defineProperty(process, 'version', origNodeVersion);
  privateStorageHarness.adapterHome = null;
  privateStorageHarness.adapterAshlrHome = null;
  rmSync(tmpHome, { recursive: true, force: true });
  restoreFixtureHome();
  process.env.PATH = origPath;
});

// ---------------------------------------------------------------------------
// DoctorReport structure
// ---------------------------------------------------------------------------

describe('runDoctor — report structure', () => {
  it('returns a DoctorReport with a generatedAt ISO timestamp', async () => {
    const cfg = makeConfig(tmpHome);
    const report = await runDoctor(cfg);
    expect(() => new Date(report.generatedAt)).not.toThrow();
    expect(new Date(report.generatedAt).toISOString()).toBe(report.generatedAt);
    expect(externalReportProbes.tools).toHaveBeenCalledOnce();
    expect(externalReportProbes.identity).toHaveBeenCalledOnce();
    expect(report.checks.find((check) => check.id === 'ashlr-tools-installed'))
      .toMatchObject({ label: 'Phantom tools installed', status: 'warn', detail: 'No ecosystem tools installed; 0/0 installed' });
    expect(report.checks.find((check) => check.id === 'identity'))
      .toMatchObject({ status: 'pass', detail: 'Not signed in to Phantom cloud (optional). Sign in for cloud identity: phantom login' });
  }, 15_000);

  it('returns a checks array with at least one check', async () => {
    const cfg = makeConfig(tmpHome);
    const report = await runDoctor(cfg);
    expect(Array.isArray(report.checks)).toBe(true);
    expect(report.checks.length).toBeGreaterThan(0);
  }, 15_000);

  it('every check has id, label, status, detail fields', async () => {
    const cfg = makeConfig(tmpHome);
    const report = await runDoctor(cfg);
    for (const check of report.checks) {
      expect(typeof check.id).toBe('string');
      expect(check.id.length).toBeGreaterThan(0);
      expect(typeof check.label).toBe('string');
      expect(['pass', 'warn', 'fail']).toContain(check.status);
      expect(typeof check.detail).toBe('string');
    }
  });

  it('summary counts match actual check statuses', async () => {
    const cfg = makeConfig(tmpHome);
    const report = await runDoctor(cfg);
    const pass = report.checks.filter(c => c.status === 'pass').length;
    const warn = report.checks.filter(c => c.status === 'warn').length;
    const fail = report.checks.filter(c => c.status === 'fail').length;
    expect(report.summary.pass).toBe(pass);
    expect(report.summary.warn).toBe(warn);
    expect(report.summary.fail).toBe(fail);
  });

  it('summary.pass + summary.warn + summary.fail equals checks.length', async () => {
    const cfg = makeConfig(tmpHome);
    const report = await runDoctor(cfg);
    const total = report.summary.pass + report.summary.warn + report.summary.fail;
    expect(total).toBe(report.checks.length);
  });
});

// ---------------------------------------------------------------------------
// Healthy scenario — all green
// ---------------------------------------------------------------------------

describe('runDoctor — all healthy', () => {
  it('has zero fail checks when everything is up', async () => {
    const cfg = makeConfig(tmpHome);
    const report = await runDoctor(cfg);
    expect(report.summary.fail).toBe(0);
  });

  it('has at least one pass check when everything is up', async () => {
    const cfg = makeConfig(tmpHome);
    const report = await runDoctor(cfg);
    expect(report.summary.pass).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// No local provider up → warn, not fail (matches preflight readiness)
// ---------------------------------------------------------------------------

describe('runDoctor — no local provider up', () => {
  beforeEach(() => {
    _providerRegistry = {
      providers: [
        { id: 'lmstudio', url: 'http://localhost:1234/v1/models', up: false, models: [], error: 'ECONNREFUSED' },
        { id: 'ollama',   url: 'http://localhost:11434/api/tags', up: false, models: [], error: 'ECONNREFUSED' },
      ],
      activeProvider: null,
      chain: ['lmstudio', 'ollama'],
    };
  });

  it('warns, without failing, when no local provider is up', async () => {
    const cfg = makeConfig(tmpHome);
    const report = await runDoctor(cfg);
    const active = report.checks.find(c => c.id === 'provider:active');
    expect(active?.status).toBe('warn');
    expect(active?.detail).toMatch(/--allow-cloud/);
    expect(active?.fix).toMatch(/ollama serve/);
    expect(report.checks.some(c => c.status === 'fail' && c.id.startsWith('provider'))).toBe(false);
  });

  it('summary counts still match the checks', async () => {
    const cfg = makeConfig(tmpHome);
    const report = await runDoctor(cfg);
    expect(report.summary.fail).toBe(report.checks.filter(c => c.status === 'fail').length);
    expect(report.summary.warn).toBe(report.checks.filter(c => c.status === 'warn').length);
  });

  it('reports one provider warning, naming every probed endpoint, instead of one per endpoint', async () => {
    const cfg = makeConfig(tmpHome);
    const report = await runDoctor(cfg);
    const providerWarns = report.checks.filter(c => c.id.startsWith('provider:') && c.status === 'warn');
    expect(providerWarns.map(c => c.id)).toEqual(['provider:active']);
    expect(providerWarns[0]?.detail).toContain('lmstudio http://localhost:1234/v1/models');
    expect(providerWarns[0]?.detail).toContain('ollama http://localhost:11434/api/tags');
  });
});

describe('runDoctor — one local provider up', () => {
  beforeEach(() => {
    _providerRegistry = {
      providers: [
        { id: 'lmstudio', url: 'http://localhost:1234/v1/models', up: false, models: [], error: 'ECONNREFUSED' },
        { id: 'ollama',   url: 'http://localhost:11434/api/tags', up: true, models: ['llama3:8b'] },
      ],
      activeProvider: 'ollama',
      chain: ['lmstudio', 'ollama'],
    };
  });

  it('still lists each endpoint so a down one beside a working one stays visible', async () => {
    const cfg = makeConfig(tmpHome);
    const report = await runDoctor(cfg);
    expect(report.checks.find(c => c.id === 'provider:ollama')?.status).toBe('pass');
    expect(report.checks.find(c => c.id === 'provider:lmstudio')?.status).toBe('warn');
    expect(report.checks.find(c => c.id === 'provider:active')?.status).toBe('pass');
  });
});

// ---------------------------------------------------------------------------
// Phantom not installed → warn or fail
// ---------------------------------------------------------------------------

describe('runDoctor — phantom not installed', () => {
  beforeEach(() => {
    _phantomStatus = makePhantomStatus({
      installed: false,
      version: null,
      initialized: false,
      secretNames: [],
    });
  });

  it('produces a warn or fail check for phantom when not installed', async () => {
    const cfg = makeConfig(tmpHome);
    const report = await runDoctor(cfg);
    const phantomChecks = report.checks.filter(c => c.id.includes('phantom'));
    expect(phantomChecks.length).toBeGreaterThan(0);
    const hasProblem = phantomChecks.some(c => c.status === 'warn' || c.status === 'fail');
    expect(hasProblem).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Phantom not initialized → warn
// ---------------------------------------------------------------------------

describe('runDoctor — phantom installed but project not configured', () => {
  beforeEach(() => {
    _phantomStatus = makePhantomStatus({
      installed: true,
      version: '0.6.0',
      initialized: false,
      secretNames: [],
    });
  });

  it('produces a warn or fail for phantom when not initialized', async () => {
    const cfg = makeConfig(tmpHome);
    const report = await runDoctor(cfg);
    const phantomChecks = report.checks.filter(c => c.id.includes('phantom'));
    expect(phantomChecks.length).toBeGreaterThan(0);
    const hasProblem = phantomChecks.some(c => c.status === 'warn' || c.status === 'fail');
    expect(hasProblem).toBe(true);
  });
});

describe('runDoctor — Secrets metadata observation boundaries', () => {
  it('does not recommend initialization when metadata is unsupported or failed', async () => {
    _phantomStatus = makePhantomStatus({
      version: '0.7.9', initialized: false, secretNames: [], error: 'unsupported_status_contract',
    });
    const report = await runDoctor(makeConfig(tmpHome));
    expect(report.checks.find(c => c.id === 'phantom')).toMatchObject({
      status: 'warn', detail: 'phantom v0.7.9 installed, project metadata status unverified',
    });
    expect(report.checks.find(c => c.id === 'phantom')?.fix).not.toBe('phantom init');
  });

  it('reports configured metadata without claiming vault or injection readiness', async () => {
    _phantomStatus = makePhantomStatus({ version: '0.7.9', initialized: true, secretNames: ['TEST_NAME'] });
    const report = await runDoctor(makeConfig(tmpHome));
    expect(report.checks.find(c => c.id === 'phantom')).toMatchObject({
      status: 'pass',
      detail: 'phantom v0.7.9 installed, project configured (1 secret name; vault readiness unverified)',
    });
  });
});

// ---------------------------------------------------------------------------
// Locus identity plane
// ---------------------------------------------------------------------------

describe('checkLocus / runDoctor — locus', () => {
  it('passes when agent report is ready with healthy pin', () => {
    _locusAvailable = true;
    _locusProbe = makeLocusProbe({ gateOk: true });
    const c = checkLocus();
    expect(c.id).toBe('locus');
    expect(c.status).toBe('pass');
    expect(c.detail).toContain('status=ready');
    expect(c.detail).toContain('pin=personal:personal');
  });

  it('warns when locus is not on PATH (optional companion)', () => {
    _locusAvailable = false;
    _locusProbe = makeLocusProbe({ available: false });
    const prev = process.env.LOCUS_ENFORCE;
    delete process.env.LOCUS_ENFORCE;
    try {
      const c = checkLocus();
      expect(c.status).toBe('warn');
      expect(c.detail).toMatch(/not found on PATH.*optional/i);
      expect(c.fix).toBeTruthy();
    } finally {
      if (prev === undefined) delete process.env.LOCUS_ENFORCE;
      else process.env.LOCUS_ENFORCE = prev;
    }
  });

  it('fails when locus is not on PATH and LOCUS_ENFORCE=enforce', () => {
    _locusAvailable = false;
    _locusProbe = makeLocusProbe({ available: false });
    const prev = process.env.LOCUS_ENFORCE;
    process.env.LOCUS_ENFORCE = 'enforce';
    try {
      const c = checkLocus();
      expect(c.status).toBe('fail');
      expect(c.detail).toMatch(/not found on PATH.*LOCUS_ENFORCE/i);
      expect(c.fix).toBeTruthy();
    } finally {
      if (prev === undefined) delete process.env.LOCUS_ENFORCE;
      else process.env.LOCUS_ENFORCE = prev;
    }
  });

  it('fails when agent status is unsafe', () => {
    _locusAvailable = true;
    _locusProbe = makeLocusProbe({
      gateOk: false,
      exitCode: 2,
      report: {
        version: '1',
        ready: false,
        status: 'unsafe',
        status_oneline: 'invalid',
        home: '/tmp/locus',
        pin: null,
        mcp_registered: { claude: false, cursor: false, codex: false },
        doctor: {},
        commands: { enter: 'locus enter', whoami: 'locus whoami' },
        required_servers: ['locus', 'phantom'],
        mcp_command: 'locus-mcp',
        next_steps: ['locus doctor --json'],
      },
    });
    const c = checkLocus();
    expect(c.status).toBe('fail');
    expect(c.detail).toContain('status=unsafe');
    expect(c.fix).toBeTruthy();
  });

  it('warns when protected / unpinned', () => {
    _locusAvailable = true;
    _locusProbe = makeLocusProbe({
      gateOk: false,
      exitCode: 1,
      report: {
        version: '1',
        ready: false,
        status: 'protected',
        status_oneline: 'unpinned',
        home: '/tmp/locus',
        pin: null,
        mcp_registered: { claude: false, cursor: false, codex: false },
        doctor: {},
        commands: { enter: 'locus enter', whoami: 'locus whoami' },
        required_servers: ['locus', 'phantom'],
        mcp_command: 'locus-mcp',
        next_steps: ['locus enter <alias>'],
      },
    });
    const c = checkLocus();
    expect(c.status).toBe('warn');
    expect(c.detail).toContain('unpinned');
    expect(c.fix).toMatch(/locus enter/i);
  });

  it('runDoctor includes a locus check', async () => {
    const cfg = makeConfig(tmpHome);
    const report = await runDoctor(cfg);
    const locus = report.checks.find(c => c.id === 'locus');
    expect(locus).toBeDefined();
    expect(locus?.status).toBe('pass');
  });
});

// ---------------------------------------------------------------------------
// Locus firm profile soft-warn (production fleets; monorepo default off)
// ---------------------------------------------------------------------------

describe('checkLocusFirm / runDoctor — locus-firm', () => {
  function writeEnrollment(count: number): void {
    const ashlrDir = join(tmpHome, '.ashlr');
    mkdirSync(ashlrDir, { recursive: true });
    // Registry schema: exactly { repos: string[] } of absolute paths (no extra keys).
    const repos = Array.from({ length: count }, (_, i) => join(tmpHome, `repo-${i}`));
    writeFileSync(
      join(ashlrDir, 'enrollment.json'),
      `${JSON.stringify({ repos })}\n`,
      { mode: 0o600 },
    );
  }

  it('passes quietly when no repos are enrolled (monorepo-safe default)', () => {
    _locusAvailable = true;
    writeEnrollment(0);
    const c = checkLocusFirm(makeConfig(tmpHome));
    expect(c.id).toBe('locus-firm');
    expect(c.status).toBe('pass');
    expect(c.detail).toMatch(/no enrolled repos|monorepo/i);
  });

  it('soft-warns when enrolled>0, locus available, and firm false', () => {
    _locusAvailable = true;
    writeEnrollment(1);
    const c = checkLocusFirm(makeConfig(tmpHome));
    expect(c.status).toBe('warn');
    expect(c.detail).toMatch(/consider locus\.firm for production/i);
    expect(c.fix).toMatch(/locus\.firm/i);
  });

  it('passes when firm is true with enrolled repos', () => {
    _locusAvailable = true;
    writeEnrollment(2);
    const cfg = makeConfig(tmpHome);
    cfg.locus = { firm: true };
    const c = checkLocusFirm(cfg);
    expect(c.status).toBe('pass');
    expect(c.detail).toMatch(/locus\.firm=true/);
  });

  it('does not warn when locus is unavailable (even if enrolled)', () => {
    _locusAvailable = false;
    writeEnrollment(1);
    const c = checkLocusFirm(makeConfig(tmpHome));
    expect(c.status).toBe('pass');
    expect(c.detail).toMatch(/not installed|N\/A/i);
  });

  it('runDoctor includes locus-firm and soft-warns under production conditions', {
    timeout: 15_000,
  }, async () => {
    _locusAvailable = true;
    writeEnrollment(1);
    const cfg = makeConfig(tmpHome);
    const report = await runDoctor(cfg);
    const firm = report.checks.find(c => c.id === 'locus-firm');
    expect(firm).toBeDefined();
    expect(firm?.status).toBe('warn');
    expect(firm?.detail).toMatch(/consider locus\.firm for production/i);
  });
});

// ---------------------------------------------------------------------------
// Config check — present and readable
// ---------------------------------------------------------------------------

describe('runDoctor — config check', () => {
  it('includes a config check', async () => {
    const cfg = makeConfig(tmpHome);
    const report = await runDoctor(cfg);
    const configCheck = report.checks.find(c => c.id === 'config');
    expect(configCheck).toBeDefined();
  });

  it('config check passes when config file exists', async () => {
    const cfg = makeConfig(tmpHome);
    const report = await runDoctor(cfg);
    const configCheck = report.checks.find(c => c.id === 'config');
    expect(configCheck?.status).toBe('pass');
  });
});

// ---------------------------------------------------------------------------
// Fix field — structured remediation hints
// ---------------------------------------------------------------------------

describe('runDoctor — compatible CLI installation guidance', () => {
  it('uses the canonical package when both workbench commands are absent', async () => {
    process.env.PATH = '';
    const report = await runDoctor(makeConfig(tmpHome));
    expect(report.checks.find(check => check.id === 'ashlr')).toMatchObject({
      label: 'Phantom CLI installed (phm / ashlr)', status: 'fail',
      fix: process.platform === 'win32'
        ? 'Run: npm install -g @ashlr/phantom, then reopen PowerShell.'
        : 'Run: npm install -g @ashlr/phantom  (or ensure ~/.local/bin is on PATH)',
    });
    expect(report.checks.find(check => check.id === 'mcp-plugin')?.label)
      .toBe('Phantom MCP plugin registered (ashlr)');
  });

  it('does not ask for ~/.local/bin on PATH when phm is already on PATH (npm -g install)', async () => {
    installAshlrShim(tmpHome, 'phm');
    isolateCommandPath();
    const check = (await runDoctor(makeConfig(tmpHome))).checks.find(c => c.id === 'local-bin');
    expect(check?.status).toBe('pass');
    expect(check?.detail).toMatch(/^not needed: phm is on PATH at /);
  });

  it('still warns about ~/.local/bin when phm is not on PATH either', async () => {
    mkdirSync(join(tmpHome, 'bin'), { recursive: true });
    isolateCommandPath();
    const check = (await runDoctor(makeConfig(tmpHome))).checks.find(c => c.id === 'local-bin');
    expect(check?.status).toBe('warn');
    if (process.platform === 'win32') {
      expect(check?.fix).toContain("[Environment]::SetEnvironmentVariable('Path'");
      expect(check?.fix).toContain(join(tmpHome, '.local', 'bin'));
    } else {
      expect(check?.fix).toContain('export PATH="$HOME/.local/bin:$PATH"');
    }
  });

  it.runIf(process.platform === 'win32')('Windows: finds ~/.local/bin on PATH regardless of case or a trailing backslash', async () => {
    mkdirSync(join(tmpHome, 'bin'), { recursive: true });
    isolateCommandPath();
    process.env['PATH'] = `${join(tmpHome, '.local', 'bin').toUpperCase()}\\;${process.env['PATH'] ?? ''}`;
    const check = (await runDoctor(makeConfig(tmpHome))).checks.find(c => c.id === 'local-bin');
    expect(check?.status).toBe('pass');
  });

  it('points unregistered MCP checks at the phm mcp commands that register them, not init', async () => {
    const report = await runDoctor(makeConfig(tmpHome));
    const plugin = report.checks.find(c => c.id === 'mcp-plugin');
    expect(plugin?.status).toBe('warn');
    expect(plugin?.fix).toContain('phm mcp install claude');
    const servers = report.checks.find(c => c.id === 'mcp-servers-discovered');
    if (servers?.status === 'warn') expect(servers.fix).toContain('phm mcp ecosystem --write');
    for (const c of [plugin, servers]) expect(c?.fix ?? '').not.toContain('ashlr init');
  });

  it('gives one MCP warning, not two, when no MCP server is registered anywhere', async () => {
    const report = await runDoctor(makeConfig(tmpHome));
    const plugin = report.checks.find(c => c.id === 'mcp-plugin');
    expect(plugin?.status).toBe('warn');
    expect(plugin?.fix).toContain('phm mcp install claude');
    expect(plugin?.fix).toContain('phm mcp ecosystem --write');
    expect(report.checks.find(c => c.id === 'mcp-servers-discovered')).toBeUndefined();
  });

  it('still reports discovered servers beside a missing Phantom gateway', async () => {
    writeFileSync(join(tmpHome, '.mcp.json'), JSON.stringify({ mcpServers: { other: { command: 'other-mcp' } } }));
    const report = await runDoctor(makeConfig(tmpHome));
    expect(report.checks.find(c => c.id === 'mcp-plugin')?.status).toBe('warn');
    expect(report.checks.find(c => c.id === 'mcp-servers-discovered')?.status).toBe('pass');
  });

  it('points a missing companion set at phm companions', async () => {
    const tools = (await runDoctor(makeConfig(tmpHome))).checks.find(c => c.id === 'ashlr-tools-installed');
    if (tools?.status === 'warn') expect(tools.fix).toBe('See where to install each companion: phm companions');
  });

  it('recognizes the canonical phm command and prefers it over ashlr', async () => {
    installAshlrShim(tmpHome, 'phm');
    isolateCommandPath();
    const report = await runDoctor(makeConfig(tmpHome));
    const check = report.checks.find(check => check.id === 'ashlr');
    expect(check?.status).toBe('pass');
    expect(realpathSync.native(check!.detail!))
      .toBe(realpathSync.native(join(tmpHome, 'bin', process.platform === 'win32' ? 'phm.cmd' : 'phm')));
  });

  it('still recognizes the compatible ashlr launcher', async () => {
    isolateCommandPath();
    const report = await runDoctor(makeConfig(tmpHome));
    const check = report.checks.find(check => check.id === 'ashlr');
    expect(check?.status).toBe('pass');
    expect(realpathSync.native(check!.detail!))
      .toBe(realpathSync.native(join(tmpHome, 'bin', process.platform === 'win32' ? 'ashlr.cmd' : 'ashlr')));
  });

  it('recognizes phm when the compatible launcher is absent', async () => {
    installAshlrShim(tmpHome, 'phm');
    rmSync(join(tmpHome, 'bin', process.platform === 'win32' ? 'ashlr.cmd' : 'ashlr'));
    isolateCommandPath();
    const report = await runDoctor(makeConfig(tmpHome));
    expect(report.checks.find(check => check.id === 'ashlr')?.status).toBe('pass');
  });

  it('does not treat the separate phantom Secrets binary as the workbench', async () => {
    installAshlrShim(tmpHome, 'phantom');
    rmSync(join(tmpHome, 'bin', process.platform === 'win32' ? 'ashlr.cmd' : 'ashlr'));
    isolateCommandPath();
    const report = await runDoctor(makeConfig(tmpHome));
    expect(report.checks.find(check => check.id === 'ashlr')?.status).toBe('fail');
  });
});

describe('runDoctor — Node runtime minimum', () => {
  it.each([
    ['v18.20.8', 'fail'],
    ['v20.19.0', 'fail'],
    ['v22.0.0', 'fail'],
    ['v22.14.9', 'fail'],
    ['v22.15.0', 'pass'],
    ['v22.15.1', 'pass'],
    ['v22.22.3', 'pass'],
    ['v23.0.0', 'pass'],
    ['v24.0.0', 'pass'],
    ['v22.15.0-rc.1', 'fail'],
    ['v24.0.0-nightly.1', 'fail'],
    ['v22.invalid', 'fail'],
  ])('reports %s as %s', async (version, status) => {
    Object.defineProperty(process, 'version', { ...origNodeVersion, value: version });
    const report = await runDoctor(makeConfig(tmpHome));
    const node = report.checks.find(check => check.id === 'node');
    expect(node?.status).toBe(status);
    expect(node?.detail).toContain('22.15.0');
    if (status === 'fail') expect(node?.fix).toContain('22.15.0+');
  });

  it('matches the package engine requirement', () => {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    expect(pkg.engines.node).toBe('>=22.15.0');
  });
});

describe('runDoctor — fix hints', () => {
  beforeEach(() => {
    _phantomStatus = makePhantomStatus({
      installed: false,
      version: null,
      initialized: false,
      secretNames: [],
    });
  });

  it('provides a fix hint for phantom not installed', async () => {
    const cfg = makeConfig(tmpHome);
    const report = await runDoctor(cfg);
    const failing = report.checks.filter(
      c => c.id.includes('phantom') && (c.status === 'fail' || c.status === 'warn'),
    );
    // At least one problematic phantom check should have a fix suggestion.
    const hasFix = failing.some(c => typeof c.fix === 'string' && c.fix.length > 0);
    expect(hasFix).toBe(true);
    expect(report.checks.find(c => c.id === 'phantom')).toMatchObject({
      label: 'Phantom Secrets CLI (phantom)',
      fix: 'Install Phantom Secrets (phantom): https://github.com/ashlrai/phantom-secrets#installation',
    });
  });
});

// ---------------------------------------------------------------------------
// runDoctor never throws — even with degenerate config
// ---------------------------------------------------------------------------

describe('runDoctor — never throws', () => {
  it('completes without throwing when providers are down and phantom is absent', async () => {
    _phantomStatus = makePhantomStatus({
      installed: false,
      version: null,
      initialized: false,
      secretNames: [],
      error: 'not found',
    });
    _providerRegistry = {
      providers: [],
      activeProvider: null,
      chain: [],
    };

    const cfg = makeConfig(tmpHome);
    await expect(runDoctor(cfg)).resolves.toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// Fresh-install states that are normal, not problems
// ---------------------------------------------------------------------------

describe('runDoctor — fresh-install optional states', () => {
  it('passes the identity check when not signed in to Phantom cloud, and says how to sign in', async () => {
    const report = await runDoctor(makeConfig(tmpHome));
    const identity = report.checks.find(c => c.id === 'identity');
    expect(identity?.status).toBe('pass');
    expect(identity?.detail).toMatch(/optional/);
    expect(identity?.detail).toContain('phantom login');
  });

  it('passes an empty genome once ~/.ashlr/genome exists', async () => {
    mkdirSync(join(tmpHome, '.ashlr', 'genome'), { recursive: true });
    const report = await runDoctor(makeConfig(tmpHome));
    const genome = report.checks.find(c => c.id === 'genome-memory');
    expect(genome?.status).toBe('pass');
    expect(genome?.detail).toContain('fills as you work');
  });

  it('still warns when ~/.ashlr/genome is missing, so doctor --fix can create it', async () => {
    const report = await runDoctor(makeConfig(tmpHome));
    const genome = report.checks.find(c => c.id === 'genome-memory');
    expect(genome?.status).toBe('warn');
  });
});
