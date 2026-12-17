/**
 * Actionable error messages and --debug stack gating for `phm run`, `phm runs`,
 * `phm wire`, `phm gh`, `phm ship`, and `phm spec`.
 *
 * Pure unit suite: mocks command dependencies so no network, real git/gh/deploy
 * commands, or live user directories are touched.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AshlrConfig, ShipGate } from '../src/core/types.js';

const mocks = vi.hoisted(() => ({
  runGoal: vi.fn(),
  loadRun: vi.fn(),
  listRuns: vi.fn(),
  loadConfig: vi.fn(),
  orchestratorLoadFail: false,
  detectEditors: vi.fn(),
  wireEditor: vi.fn(),
  inspectEditorWiring: vi.fn(),
  listPrs: vi.fn(),
  listIssues: vi.fn(),
  githubStatus: vi.fn(),
  createPr: vi.fn(),
  runShipGate: vi.fn(),
  deploy: vi.fn(),
  authorSpec: vi.fn(),
  listSpecs: vi.fn(),
  loadSpec: vi.fn(),
  refineSpec: vi.fn(),
}));

vi.mock('../src/core/run/orchestrator.js', () => ({
  DEFAULT_MAX_TOKENS: 100_000,
  DEFAULT_MAX_STEPS: 20,
  DEFAULT_PARALLEL: 3,
  get runGoal() {
    if (mocks.orchestratorLoadFail) throw new Error('cannot resolve orchestrator\n    at internal-loader.js:12:3');
    return mocks.runGoal;
  },
  loadRun: (...a: unknown[]) => mocks.loadRun(...a),
  get listRuns() {
    if (mocks.orchestratorLoadFail) throw new Error('cannot resolve orchestrator\n    at internal-loader.js:12:3');
    return mocks.listRuns;
  },
}));

vi.mock('../src/core/config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/config.js')>();
  return {
    ...actual,
    loadConfig: () => mocks.loadConfig(),
  };
});

vi.mock('../src/core/integrations/editors.js', () => ({
  ALL_EDITOR_TARGETS: ['claude', 'codex', 'cursor', 'gemini'] as const,
  detectEditors: (...a: unknown[]) => mocks.detectEditors(...a),
  wireEditor: (...a: unknown[]) => mocks.wireEditor(...a),
  inspectEditorWiring: (...a: unknown[]) => mocks.inspectEditorWiring(...a),
}));

vi.mock('../src/core/integrations/github.js', () => ({
  listPrs: (...a: unknown[]) => mocks.listPrs(...a),
  listIssues: (...a: unknown[]) => mocks.listIssues(...a),
  githubStatus: (...a: unknown[]) => mocks.githubStatus(...a),
  createPr: (...a: unknown[]) => mocks.createPr(...a),
}));

vi.mock('../src/core/lifecycle/ship.js', () => ({
  runShipGate: (...a: unknown[]) => mocks.runShipGate(...a),
  deploy: (...a: unknown[]) => mocks.deploy(...a),
}));

vi.mock('../src/core/spec/spec-store.js', () => ({
  authorSpec: (...a: unknown[]) => mocks.authorSpec(...a),
  listSpecs: (...a: unknown[]) => mocks.listSpecs(...a),
  loadSpec: (...a: unknown[]) => mocks.loadSpec(...a),
  refineSpec: (...a: unknown[]) => mocks.refineSpec(...a),
}));

import { cmdRun, cmdRuns, parseRunArgs } from '../src/cli/run.js';
import { cmdWire } from '../src/cli/wire.js';
import { cmdGh } from '../src/cli/gh.js';
import { cmdShip } from '../src/cli/ship.js';
import { cmdSpec } from '../src/cli/spec.js';

let stdout = '';
let stderr = '';
let savedArgv: string[];

function captureIo(): void {
  stdout = '';
  stderr = '';
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
    stdout += String(chunk);
    return true;
  });
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
    stderr += String(chunk);
    return true;
  });
  vi.spyOn(console, 'log').mockImplementation((...parts: unknown[]) => {
    stdout += parts.join(' ') + '\n';
  });
  vi.spyOn(console, 'error').mockImplementation((...parts: unknown[]) => {
    stderr += parts.join(' ') + '\n';
  });
}

function errorWithStack(message: string, stackFrame = '    at secretInternals (/repo/src/internal.ts:42:9)'): Error {
  const err = new Error(message);
  err.stack = `Error: ${message}\n${stackFrame}\n    at async main (/repo/src/cli/index.ts:10:5)`;
  return err;
}

const PASSING_GATE: ShipGate = {
  passed: true,
  checks: [{ id: 'lint', label: 'Lint', status: 'pass', detail: 'ok' }],
  summary: { pass: 1, warn: 0, fail: 0, skip: 0 },
};

beforeEach(() => {
  savedArgv = [...process.argv];
  process.argv = ['node', 'phm'];
  vi.clearAllMocks();
  mocks.orchestratorLoadFail = false;
  mocks.loadConfig.mockReturnValue({});
  mocks.loadRun.mockReturnValue(null);
  mocks.listRuns.mockReturnValue([]);
  mocks.detectEditors.mockReturnValue([]);
  mocks.wireEditor.mockResolvedValue({ ok: true, detail: 'wired' });
  mocks.inspectEditorWiring.mockReturnValue({
    target: 'claude',
    configPath: '/tmp/.claude.json',
    detected: true,
    configFound: true,
    wired: true,
    matchesExpected: true,
    backupFound: false,
  });
  mocks.listPrs.mockReturnValue([]);
  mocks.listIssues.mockReturnValue([]);
  mocks.githubStatus.mockReturnValue({ ci: 'passing', repo: 'ashlrai/phantom', isRepo: true });
  mocks.createPr.mockResolvedValue({ ok: true, url: 'https://github.invalid/pr/1', detail: 'created' });
  mocks.runShipGate.mockResolvedValue(PASSING_GATE);
  mocks.deploy.mockResolvedValue({ ran: false, dryRun: true, detail: 'dry-run' });
  mocks.listSpecs.mockReturnValue([]);
  mocks.loadSpec.mockReturnValue(null);
  captureIo();
});

afterEach(() => {
  process.argv = savedArgv;
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// 1–5. phm run / phm runs
// ---------------------------------------------------------------------------

describe('phm run / phm runs actionable errors', () => {
  it('1. run show / --resume not found explains where runs live and points to `phm runs`', async () => {
    expect(await cmdRun(['show', 'missing-42'])).toBe(1);
    expect(stderr).toContain('Run "missing-42" was not found');
    expect(stderr).toContain('~/.ashlr/runs');
    expect(stderr).toContain('phm runs');

    stderr = '';
    expect(await cmdRun(['--resume', 'missing-99'])).toBe(1);
    expect(stderr).toContain('Cannot resume run "missing-99"');
    expect(stderr).toContain('phm runs');
  });

  it('1b. --resume read failure hides stack frames by default and shows them under --debug', async () => {
    mocks.loadRun.mockImplementation(() => {
      throw errorWithStack('corrupt JSON\n    at embeddedFrame.ts:9:1');
    });

    expect(await cmdRun(['--resume', 'bad-1'])).toBe(1);
    expect(stderr).toContain('Could not load saved run "bad-1"');
    expect(stderr).toContain('corrupt JSON');
    expect(stderr).toContain('phm runs');
    expect(stderr).toContain('phm --debug run --resume bad-1');
    expect(stderr).not.toContain('embeddedFrame.ts');
    expect(stderr).not.toContain('secretInternals');

    stderr = '';
    process.argv = ['node', 'phm', '--debug', 'run', '--resume', 'bad-1'];
    expect(await cmdRun(['--resume', 'bad-1'])).toBe(1);
    expect(stderr).toContain('secretInternals');
  });

  it('2. config load failure names config file and `phm config list` / `phm doctor` without stack trace', async () => {
    mocks.loadConfig.mockImplementation(() => {
      throw errorWithStack('Unexpected token } in JSON');
    });

    expect(await cmdRun(['Ship it', '--no-stream'])).toBe(1);
    expect(stderr).toContain('Could not load Phantom configuration');
    expect(stderr).toContain('~/.ashlr/config.json');
    expect(stderr).toContain('phm config list');
    expect(stderr).toContain('phm doctor');
    expect(stderr).not.toContain('secretInternals');

    stderr = '';
    process.argv = ['node', 'phm', '--debug', 'run', 'Ship it', '--engine', 'builtin'];
    expect(await cmdRun(['Ship it', '--engine', 'builtin'])).toBe(1);
    expect(stderr).toContain('phm config list');
    expect(stderr).toContain('secretInternals');
  });

  it('3. orchestrator load failure removes M4 stub wording and gives `phm update` / rebuild fix', async () => {
    mocks.orchestratorLoadFail = true;

    expect(await cmdRun(['Ship it', '--no-stream'])).toBe(1);
    expect(stderr).toContain('`phm run` could not load the run orchestrator');
    expect(stderr).toContain('phm update');
    expect(stderr).toContain('npm ci && npm run build');
    expect(stderr).not.toContain('M4');
    expect(stderr).not.toContain('internal-loader.js');

    stderr = '';
    expect(await cmdRuns([])).toBe(1);
    expect(stderr).toContain('`phm runs` could not load the run orchestrator');
    expect(stderr).toContain('phm update');
    expect(stderr).not.toContain('M4');
  });

  it('4. runGoal failure prints actionable doctor/debug fix, hides stack by default, shows stack with --debug', async () => {
    mocks.runGoal.mockRejectedValue(errorWithStack('provider timed out\n    at leaked.ts:7:2'));

    expect(await cmdRun(['Audit logs', '--no-stream'])).toBe(1);
    expect(stderr).toContain('Run failed: provider timed out');
    expect(stderr).toContain('phm doctor');
    expect(stderr).toContain('phm --debug run');
    expect(stderr).not.toContain('leaked.ts');
    expect(stderr).not.toContain('secretInternals');

    stderr = '';
    process.argv = ['node', 'phm', '--debug', 'run', 'Audit logs'];
    expect(await cmdRun(['Audit logs', '--no-stream'])).toBe(1);
    expect(stderr).toContain('secretInternals');
  });

  it('5. run usage errors explain why and give exact commands', async () => {
    expect(parseRunArgs(['show']).usageError).toContain('phm runs');
    expect(parseRunArgs(['x', '--engine', 'bogus']).usageError).toContain('phm run --help');
    expect(parseRunArgs(['x', '--engine', 'meta-muse']).usageError).toContain('phm config list');
    expect(
      parseRunArgs(['x', '--engine', 'meta-muse'], { foundry: { allowedBackends: ['meta-muse'], sandboxExternal: false } } as AshlrConfig).usageError,
    ).toContain('--sandbox-engine');
    expect(parseRunArgs(['x', '--model']).usageError).toContain('phm models');
    expect(parseRunArgs(['x', '--resume']).usageError).toContain('phm runs');
    expect(parseRunArgs(['x', '--bogus']).usageError).toContain('phm run --help');
    expect(parseRunArgs(['one', 'two']).usageError).toContain('phm run "<goal>"');
    expect(parseRunArgs([]).usageError).toContain('phm run "<goal>"');

    expect(await cmdRun(['--resume', 'r1', '--estimate'])).toBe(2);
    expect(stderr).toContain('--estimate requires a goal');
    expect(stderr).toContain('phm run "<goal>" --estimate');
  });
});

// ---------------------------------------------------------------------------
// 6–8. phm wire / phm wire status
// ---------------------------------------------------------------------------

describe('phm wire / phm wire status actionable errors', () => {
  it('7. wire usage errors explain why and name exact commands', async () => {
    const cases: Array<[string[], string]> = [
      [['claude', '--config'], 'phm wire claude --config'],
      [['--config', '/tmp/a.json'], 'phm wire claude --config <path>'],
      [['claude', 'cursor'], 'phm wire all'],
      [['--bogus'], 'phm wire --help'],
      [['vscode'], 'claude, codex, cursor, gemini, or all'],
    ];
    for (const [args, expected] of cases) {
      stderr = '';
      expect(await cmdWire(args)).toBe(2);
      expect(stderr).toContain(expected);
    }
  });

  it('8. wire target failure strips stack traces by default, prints debug frames with --debug, and points to `phm wire status`', async () => {
    mocks.wireEditor.mockRejectedValue(errorWithStack('disk full\n    at editor-io.ts:88:4'));

    expect(await cmdWire(['claude'])).toBe(1);
    expect(stdout).toContain('disk full');
    expect(stdout).toContain('phm wire status');
    expect(stdout).toContain('phm doctor');
    expect(stdout + stderr).not.toContain('editor-io.ts');
    expect(stdout + stderr).not.toContain('secretInternals');

    stdout = '';
    stderr = '';
    process.argv = ['node', 'phm', '--debug', 'wire', 'claude'];
    expect(await cmdWire(['claude'])).toBe(1);
    expect(stderr).toContain('secretInternals');
  });

  it('8b. wire status with malformed config gives backup/recovery fix command', async () => {
    mocks.inspectEditorWiring.mockReturnValue({
      target: 'claude',
      configPath: '/tmp/.claude.json',
      detected: true,
      configFound: true,
      wired: false,
      matchesExpected: false,
      backupFound: true,
      error: 'Unexpected end of JSON input',
    });

    expect(await cmdWire(['status', 'claude'])).toBe(1);
    expect(stdout).toContain('.bak');
    expect(stdout).toContain('phm wire status');
  });
});

// ---------------------------------------------------------------------------
// 9–11. phm gh
// ---------------------------------------------------------------------------

describe('phm gh actionable errors', () => {
  it('10. gh usage errors explain why and give runnable examples', async () => {
    expect(await cmdGh(['pr', 'create', '--yes'])).toBe(2);
    expect(stderr).toContain('--title <title> is required');
    expect(stderr).toContain('phm gh pr create --title');

    stderr = '';
    expect(await cmdGh(['pr', 'create', '--title', 'Fix', '--bogus', '--yes'])).toBe(2);
    expect(stderr).toContain('unknown argument');
    expect(stderr).toContain('No PR was created');
    expect(stderr).toContain('phm gh help');

    stderr = '';
    expect(await cmdGh(['releases'])).toBe(2);
    expect(stderr).toContain('unknown gh subcommand');
    expect(stderr).toContain('pr, issue, and ci');
    expect(stderr).toContain('phm gh help');
  });

  it('11a. gh pr create thrown error hides stack by default, prints stack under --debug, and suggests `gh auth status`', async () => {
    mocks.createPr.mockRejectedValue(errorWithStack('socket hang up\n    at gh-net.ts:5:1'));

    expect(await cmdGh(['pr', 'create', '--title', 'Fix', '--yes'])).toBe(1);
    expect(stderr).toContain('Could not create pull request (socket hang up)');
    expect(stderr).toContain('gh auth status');
    expect(stderr).toContain('phm --debug gh pr create');
    expect(stderr).not.toContain('gh-net.ts');
    expect(stderr).not.toContain('secretInternals');

    stderr = '';
    process.argv = ['node', 'phm', '--debug', 'gh', 'pr', 'create', '--title', 'Fix', '--yes'];
    expect(await cmdGh(['pr', 'create', '--title', 'Fix', '--yes'])).toBe(1);
    expect(stderr).toContain('secretInternals');
  });

  it('11b. gh pr create result failure gives targeted fix for missing gh, auth failure, and general errors', async () => {
    mocks.createPr.mockResolvedValueOnce({ ok: false, url: null, detail: 'spawn gh ENOENT' });
    expect(await cmdGh(['pr', 'create', '--title', 'Fix', '--yes'])).toBe(1);
    expect(stdout).toContain('Install `gh` and run `gh auth login`');

    stdout = '';
    mocks.createPr.mockResolvedValueOnce({ ok: false, url: null, detail: 'To get started with GitHub CLI, please run: gh auth login' });
    expect(await cmdGh(['pr', 'create', '--title', 'Fix', '--yes'])).toBe(1);
    expect(stdout).toContain('gh auth login');

    stdout = '';
    mocks.createPr.mockResolvedValueOnce({ ok: false, url: null, detail: 'must push current branch first' });
    expect(await cmdGh(['pr', 'create', '--title', 'Fix', '--yes'])).toBe(1);
    expect(stdout).toContain('gh auth status');
    expect(stdout).toContain('git status');
  });
});

// ---------------------------------------------------------------------------
// 12–13. phm ship
// ---------------------------------------------------------------------------

describe('phm ship actionable errors', () => {
  it('12. ship usage errors explain why and give exact commands', async () => {
    const cases: Array<[string[], string]> = [
      [['--deploy'], 'phm ship --deploy vercel'],
      [['--deploy', 'heroku'], 'phm ship --help'],
      [['.', 'extra-dir'], 'phm ship <dir>'],
      [['--bogus'], 'phm ship --help'],
    ];
    for (const [args, expected] of cases) {
      stderr = '';
      expect(await cmdShip(args)).toBe(2);
      expect(stderr).toContain(expected);
    }
  });

  it('13. ship gate and deploy failures print actionable fixes, strip stacks by default, and show stacks with --debug', async () => {
    mocks.runShipGate.mockRejectedValueOnce(errorWithStack('eslint crashed\n    at gate-worker.ts:11:3'));
    expect(await cmdShip(['.'])).toBe(1);
    expect(stderr).toContain('Pre-ship gate failed (eslint crashed)');
    expect(stderr).toContain('phm doctor');
    expect(stderr).toContain('phm --debug ship --gate');
    expect(stderr).not.toContain('gate-worker.ts');
    expect(stderr).not.toContain('secretInternals');

    stderr = '';
    stdout = '';
    mocks.deploy.mockRejectedValueOnce(errorWithStack('missing Vercel token\n    at deploy-cli.ts:22:7'));
    expect(await cmdShip(['.', '--deploy', 'vercel', '--json'])).toBe(1);
    expect(stderr).toContain('Deploy to vercel failed (missing Vercel token)');
    expect(stderr).toContain('phm ship --deploy vercel');
    expect(stderr).toContain('phm --debug ship --deploy vercel');
    expect(stderr).not.toContain('deploy-cli.ts');
    expect(stderr).not.toContain('secretInternals');
    expect(JSON.parse(stdout)).toMatchObject({ deployDetail: 'error: missing Vercel token' });

    stderr = '';
    process.argv = ['node', 'phm', '--debug', 'ship', '.', '--deploy', 'vercel'];
    mocks.deploy.mockRejectedValueOnce(errorWithStack('missing Vercel token'));
    expect(await cmdShip(['.', '--deploy', 'vercel'])).toBe(1);
    expect(stderr).toContain('secretInternals');
  });
});

// ---------------------------------------------------------------------------
// 14–15. phm spec
// ---------------------------------------------------------------------------

describe('phm spec actionable errors', () => {
  it('14. spec usage and config errors explain why and give exact commands', async () => {
    const cases: Array<[string[], string]> = [
      [['new'], 'phm spec new "<goal>"'],
      [['new', '--project'], 'phm spec new --project <path>'],
      [['show'], 'phm spec list'],
      [['refine', 'spec-1'], 'phm spec refine <id> "<note>"'],
      [['list', '--bogus'], 'phm spec help'],
      [['nope'], 'Valid subcommands are new, list, show, and refine'],
    ];
    for (const [args, expected] of cases) {
      stderr = '';
      expect(await cmdSpec(args)).toBe(2);
      expect(stderr).toContain(expected);
    }

    stderr = '';
    mocks.loadConfig.mockImplementationOnce(() => {
      throw errorWithStack('Invalid config JSON');
    });
    expect(await cmdSpec(['list'])).toBe(1);
    expect(stderr).toContain('Could not load Phantom configuration');
    expect(stderr).toContain('phm config list');
    expect(stderr).not.toContain('secretInternals');
  });

  it('15. spec not-found points to `phm spec list`, and store/model failures gate stacks behind --debug', async () => {
    expect(await cmdSpec(['show', 'missing-spec'])).toBe(1);
    expect(stderr).toContain('Spec not found: missing-spec');
    expect(stderr).toContain('phm spec list');

    stderr = '';
    expect(await cmdSpec(['refine', 'missing-spec', 'add tests', '--project', '/tmp/p'])).toBe(1);
    expect(stderr).toContain('Spec not found: missing-spec');
    expect(stderr).toContain('phm spec list --project "/tmp/p"');

    stderr = '';
    mocks.authorSpec.mockRejectedValueOnce(errorWithStack('no local model running\n    at model-client.ts:31:5'));
    expect(await cmdSpec(['new', 'Build X'])).toBe(1);
    expect(stderr).toContain('Could not author spec (no local model running)');
    expect(stderr).toContain('phm doctor');
    expect(stderr).toContain('phm --debug spec new');
    expect(stderr).not.toContain('model-client.ts');
    expect(stderr).not.toContain('secretInternals');

    stderr = '';
    process.argv = ['node', 'phm', '--debug', 'spec', 'new', 'Build X'];
    mocks.authorSpec.mockRejectedValueOnce(errorWithStack('no local model running'));
    expect(await cmdSpec(['new', 'Build X'])).toBe(1);
    expect(stderr).toContain('secretInternals');
  });
});

// ---------------------------------------------------------------------------
// 6, 9, 12b, 14b. Consolidated module-unavailable messages (wire, gh, ship, spec)
// ---------------------------------------------------------------------------

describe('consolidated module-unavailable messages across wire, gh, ship, spec', () => {
  it('6, 9, 12b, 14b. explain incomplete installs with `phm update` and gate stacks behind --debug', async () => {
    vi.resetModules();
    vi.doMock('../src/core/integrations/editors.js', () => {
      throw errorWithStack('Cannot find module editors.js');
    });
    vi.doMock('../src/core/integrations/github.js', () => {
      throw errorWithStack('Cannot find module github.js');
    });
    vi.doMock('../src/core/lifecycle/ship.js', () => {
      throw errorWithStack('Cannot find module ship.js');
    });
    vi.doMock('../src/core/spec/spec-store.js', () => {
      throw errorWithStack('Cannot find module spec-store.js');
    });

    const { cmdWire: freshWire } = await import('../src/cli/wire.js');
    const { cmdGh: freshGh } = await import('../src/cli/gh.js');
    const { cmdShip: freshShip } = await import('../src/cli/ship.js');
    const { cmdSpec: freshSpec } = await import('../src/cli/spec.js');

    stderr = '';
    expect(await freshWire(['claude'])).toBe(1);
    expect(stderr).toContain('`phm wire` could not load editor integration');
    expect(stderr).toContain('phm update');
    expect(stderr).toContain('npm ci && npm run build');
    expect(stderr).not.toMatch(/^\s+at /m);

    stderr = '';
    expect(await freshWire(['status'])).toBe(1);
    expect(stderr).toContain('`phm wire status` could not load editor integration');
    expect(stderr).not.toMatch(/^\s+at /m);

    stderr = '';
    expect(await freshGh(['pr', 'list'])).toBe(1);
    expect(stderr).toContain('`phm gh pr list` could not load GitHub integration');
    expect(stderr).toContain('phm update');
    expect(stderr).not.toMatch(/^\s+at /m);

    stderr = '';
    expect(await freshShip(['.'])).toBe(1);
    expect(stderr).toContain('`phm ship` could not load the pre-ship gate module');
    expect(stderr).toContain('phm update');
    expect(stderr).not.toContain('M6');
    expect(stderr).not.toMatch(/^\s+at /m);

    stderr = '';
    expect(await freshSpec(['list'])).toBe(1);
    expect(stderr).toContain('`phm spec list` could not load the spec store');
    expect(stderr).toContain('phm update');
    expect(stderr).not.toContain('M12');
    expect(stderr).not.toMatch(/^\s+at /m);

    stderr = '';
    process.argv = ['node', 'phm', '--debug', 'gh', 'ci'];
    expect(await freshGh(['ci'])).toBe(1);
    expect(stderr).toContain('`phm gh ci` could not load GitHub integration');
    expect(stderr).toMatch(/^\s+at /m);
    expect(stderr).toContain('loadGithubModule');

    vi.doUnmock('../src/core/integrations/editors.js');
    vi.doUnmock('../src/core/integrations/github.js');
    vi.doUnmock('../src/core/lifecycle/ship.js');
    vi.doUnmock('../src/core/spec/spec-store.js');
    vi.resetModules();
  });
});
