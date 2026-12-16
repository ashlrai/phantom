/**
 * Actionable error messages and --debug stack gating for `phm swarm`,
 * `phm swarms`, `phm recall`, `phm learn`, `phm genome`, `phm models`,
 * `phm new`, and `phm mcp`, plus the shared helpers in `src/cli/errors.ts`.
 *
 * Pure unit suite: mocks core dependencies and uses temporary paths so no
 * network, git/ollama binaries, or live user configs are touched.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const mocks = vi.hoisted(() => ({
  cwd: vi.fn(),
  loadConfig: vi.fn(),
  loadSwarm: vi.fn(),
  listSwarms: vi.fn(),
  saveSwarm: vi.fn(),
  runSwarm: vi.fn(),
  rollbackTo: vi.fn(),
  recall: vi.fn(),
  appendHubEntry: vi.fn(),
  hubStorePath: vi.fn(),
  genomeHealth: vi.fn(),
  consolidateGenome: vi.fn(),
  exportGenome: vi.fn(),
  buildPlaybook: vi.fn(),
  playbookText: vi.fn(),
  listLocalModels: vi.fn(),
  ollamaInstalled: vi.fn(),
  pullModel: vi.fn(),
  startOllama: vi.fn(),
  listModelRegistry: vi.fn(),
  probeApiModelEngine: vi.fn(),
  scaffoldProject: vi.fn(),
  targetDir: vi.fn(),
  listTemplates: vi.fn(),
  getTemplate: vi.fn(),
  discoverMcpServers: vi.fn(),
  startGateway: vi.fn(),
  registerFleetNativeTools: vi.fn(),
  genomeStoreLoadFail: false,
  genomeRecallLoadFail: false,
  scaffoldLoadFail: false,
}));

vi.mock('node:process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:process')>();
  return {
    ...actual,
    cwd: () => mocks.cwd(),
  };
});

vi.mock('../src/core/config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/config.js')>();
  return {
    ...actual,
    loadConfig: () => mocks.loadConfig(),
  };
});

vi.mock('../src/core/swarm/store.js', () => ({
  loadSwarm: (...a: unknown[]) => mocks.loadSwarm(...a),
  listSwarms: () => mocks.listSwarms(),
  saveSwarm: (...a: unknown[]) => mocks.saveSwarm(...a),
}));

vi.mock('../src/core/swarm/runner.js', () => ({
  runSwarm: (...a: unknown[]) => mocks.runSwarm(...a),
}));

vi.mock('../src/core/swarm/rollback.js', () => ({
  rollbackTo: (...a: unknown[]) => mocks.rollbackTo(...a),
}));

vi.mock('../src/core/run/streaming.js', () => ({
  makeCliSink: () => () => {},
  nullSink: () => () => {},
}));

vi.mock('../src/core/genome/recall.js', () => ({
  get recall() {
    if (mocks.genomeRecallLoadFail) throw new Error('cannot resolve genome recall\n    at recall-loader.ts:5:2');
    return mocks.recall;
  },
}));

vi.mock('../src/core/genome/store.js', () => ({
  get appendHubEntry() {
    if (mocks.genomeStoreLoadFail) throw new Error('cannot resolve genome store\n    at store-loader.ts:5:2');
    return mocks.appendHubEntry;
  },
  hubStorePath: () => mocks.hubStorePath(),
  get genomeHealth() {
    if (mocks.genomeStoreLoadFail) throw new Error('cannot resolve genome store\n    at store-loader.ts:5:2');
    return mocks.genomeHealth;
  },
}));

vi.mock('../src/core/genome/consolidate.js', () => ({
  consolidateGenome: (...a: unknown[]) => mocks.consolidateGenome(...a),
}));

vi.mock('../src/core/genome/export.js', () => ({
  exportGenome: (...a: unknown[]) => mocks.exportGenome(...a),
}));

vi.mock('../src/core/genome/playbook.js', () => ({
  buildPlaybook: (...a: unknown[]) => mocks.buildPlaybook(...a),
  playbookText: (...a: unknown[]) => mocks.playbookText(...a),
}));

vi.mock('../src/core/run/model-manager.js', () => ({
  listLocalModels: (...a: unknown[]) => mocks.listLocalModels(...a),
  ollamaInstalled: () => mocks.ollamaInstalled(),
  pullModel: (...a: unknown[]) => mocks.pullModel(...a),
  startOllama: () => mocks.startOllama(),
}));

vi.mock('../src/core/fleet/model-verify.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/fleet/model-verify.js')>();
  return {
    ...actual,
    listModelRegistry: (...a: unknown[]) => mocks.listModelRegistry(...a),
  };
});

vi.mock('../src/core/providers.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/providers.js')>();
  return {
    ...actual,
    probeApiModelEngine: (...a: unknown[]) => mocks.probeApiModelEngine(...a),
  };
});

vi.mock('../src/core/lifecycle/scaffold.js', () => ({
  get scaffoldProject() {
    if (mocks.scaffoldLoadFail) throw new Error('cannot resolve scaffold\n    at scaffold-loader.ts:3:1');
    return mocks.scaffoldProject;
  },
  targetDir: (...a: unknown[]) => mocks.targetDir(...a),
}));

vi.mock('../src/core/lifecycle/templates.js', () => ({
  get listTemplates() {
    if (mocks.scaffoldLoadFail) throw new Error('cannot resolve templates\n    at template-loader.ts:3:1');
    return mocks.listTemplates;
  },
  getTemplate: (...a: unknown[]) => mocks.getTemplate(...a),
}));

vi.mock('../src/core/mcp-registry.js', () => ({
  discoverMcpServers: () => mocks.discoverMcpServers(),
}));

vi.mock('../src/core/mcp-gateway.js', () => ({
  startGateway: (...a: unknown[]) => mocks.startGateway(...a),
}));

vi.mock('../src/core/mcp-native-fleet.js', () => ({
  registerFleetNativeTools: () => mocks.registerFleetNativeTools(),
}));

import { cmdSwarm, cmdSwarms } from '../src/cli/swarm.js';
import { cmdRecall, cmdLearn, cmdGenome } from '../src/cli/genome.js';
import { cmdModels } from '../src/cli/models.js';
import { cmdNew } from '../src/cli/new.js';
import { cmdMcp } from '../src/cli/mcp.js';
import { writeCliError } from '../src/cli/errors.js';

let stdout = '';
let stderr = '';
let savedArgv: string[];
const tmpDirs: string[] = [];

function makeTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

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

function errorWithStack(message: string, stackFrame = '    at hiddenInternals (/repo/src/internal.ts:42:9)'): Error {
  const err = new Error(message);
  err.stack = `Error: ${message}\n${stackFrame}\n    at async main (/repo/src/cli/index.ts:10:5)`;
  return err;
}

beforeEach(() => {
  savedArgv = [...process.argv];
  process.argv = ['node', 'phm'];
  vi.stubEnv('ASHLR_IN_SWARM', '');
  vi.stubEnv('NO_COLOR', '1');
  vi.clearAllMocks();
  mocks.genomeStoreLoadFail = false;
  mocks.genomeRecallLoadFail = false;
  mocks.scaffoldLoadFail = false;

  mocks.cwd.mockImplementation(() => process.cwd());
  mocks.loadConfig.mockReturnValue({ version: 1 });
  mocks.loadSwarm.mockReturnValue(null);
  mocks.listSwarms.mockReturnValue([]);
  mocks.saveSwarm.mockReturnValue({ ok: true, revision: 1 });
  mocks.runSwarm.mockResolvedValue({ id: 'sw-1', status: 'done', goal: 'g', tasks: [] });
  mocks.rollbackTo.mockResolvedValue({ ok: true, detail: 'restored' });
  mocks.recall.mockResolvedValue([]);
  mocks.appendHubEntry.mockReturnValue({ id: 'g-1', title: 't', text: 'x', tags: [], source: 'cli', ts: new Date().toISOString() });
  mocks.hubStorePath.mockReturnValue('/tmp/hub.jsonl');
  mocks.genomeHealth.mockReturnValue({ totalEntries: 0, projects: 0, hubEntries: 0, sizeBytes: 0, lastLearnedAt: null, embeddingsAvailable: false });
  mocks.consolidateGenome.mockResolvedValue({ before: 0, after: 0, merged: 0, backupPath: '/tmp/bak' });
  mocks.exportGenome.mockReturnValue({ ok: true, count: 0, path: '/tmp/out.json' });
  mocks.buildPlaybook.mockResolvedValue({ goal: 'g', entries: [] });
  mocks.playbookText.mockReturnValue('');
  mocks.listLocalModels.mockResolvedValue([]);
  mocks.ollamaInstalled.mockReturnValue(true);
  mocks.pullModel.mockResolvedValue({ ok: true, detail: 'ok' });
  mocks.startOllama.mockResolvedValue({ ok: true, detail: 'started' });
  mocks.listModelRegistry.mockResolvedValue({ entries: [] });
  mocks.probeApiModelEngine.mockResolvedValue({ id: 'nim', ready: false });
  mocks.scaffoldProject.mockReturnValue({ ok: true, dir: '/tmp/app', filesWritten: [], gitInitialized: false, mcpWired: false, registered: false, warnings: [] });
  mocks.targetDir.mockImplementation((name: string) => path.join(os.homedir(), 'Desktop', 'github', 'side-projects', name));
  mocks.listTemplates.mockReturnValue([]);
  mocks.getTemplate.mockReturnValue({ id: 'node-cli', title: 'Node CLI', description: 'CLI' });
  mocks.discoverMcpServers.mockReturnValue({ servers: [] });
  mocks.startGateway.mockResolvedValue(undefined);
  mocks.registerFleetNativeTools.mockReturnValue(undefined);

  captureIo();
});

afterEach(() => {
  process.argv = savedArgv;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Shared helper: writeCliError scrubs secrets and gates stacks behind --debug
// ---------------------------------------------------------------------------

describe('shared writeCliError --debug stack gating', () => {
  it('hides stacks by default and scrubs secrets from stack frames under --debug', () => {
    const fakeToken = ['sk', 'proj', 'synthetic12345678901234567890'].join('-');
    const err = errorWithStack('boom', `    at auth (/tmp/${fakeToken}/file.ts:1:1)`);
    writeCliError('Operation failed.', err);
    expect(stderr).toContain('Operation failed.');
    expect(stderr).not.toContain('at auth');

    stderr = '';
    process.argv = ['node', 'phm', '--debug', 'status'];
    writeCliError('Operation failed.', err);
    expect(stderr).toContain('at auth');
    expect(stderr).not.toContain(fakeToken);
  });
});

// ---------------------------------------------------------------------------
// 1–5. phm swarm / phm swarms
// ---------------------------------------------------------------------------

describe('phm swarm / phm swarms actionable errors', () => {
  it('1. swarm not found in verify/approve/rollback/--resume explains where swarms live and points to `phm swarms`', async () => {
    for (const args of [['verify', 'sw-missing'], ['approve', 'sw-missing'], ['rollback', 'sw-missing']]) {
      stderr = '';
      expect(await cmdSwarm(args)).toBe(1);
      expect(stderr).toContain('Swarm "sw-missing" was not found');
      expect(stderr).toContain('~/.ashlr/swarms');
      expect(stderr).toContain('phm swarms');
    }

    stderr = '';
    expect(await cmdSwarm(['--resume', 'sw-gone'])).toBe(1);
    expect(stderr).toContain('Cannot resume swarm "sw-gone"');
    expect(stderr).toContain('phm swarms');
  });

  it('2. swarm config and resume read errors hide stacks by default and show them under --debug', async () => {
    mocks.loadConfig.mockImplementationOnce(() => {
      throw errorWithStack('Unexpected token } in JSON');
    });
    expect(await cmdSwarm(['Ship feature'])).toBe(1);
    expect(stderr).toContain('Could not load Phantom configuration');
    expect(stderr).toContain('phm config list');
    expect(stderr).toContain('phm doctor');
    expect(stderr).not.toContain('hiddenInternals');

    stderr = '';
    mocks.loadSwarm.mockImplementationOnce(() => {
      throw errorWithStack('corrupt state\n    at embedded.ts:3:1');
    });
    expect(await cmdSwarm(['--resume', 'sw-bad'])).toBe(1);
    expect(stderr).toContain('Could not load saved swarm "sw-bad"');
    expect(stderr).toContain('phm swarms');
    expect(stderr).toContain('phm --debug swarm --resume sw-bad');
    expect(stderr).not.toContain('embedded.ts');
    expect(stderr).not.toContain('hiddenInternals');

    stderr = '';
    process.argv = ['node', 'phm', '--debug', 'swarm', '--resume', 'sw-bad'];
    mocks.loadSwarm.mockImplementationOnce(() => {
      throw errorWithStack('corrupt state');
    });
    expect(await cmdSwarm(['--resume', 'sw-bad'])).toBe(1);
    expect(stderr).toContain('hiddenInternals');
  });

  it('3. swarm runtime and rollback errors give actionable doctor/git commands without internal jargon or default stacks', async () => {
    mocks.runSwarm.mockRejectedValueOnce(errorWithStack('provider unavailable\n    at leaked.ts:9:1'));
    expect(await cmdSwarm(['Refactor API'])).toBe(1);
    expect(stderr).toContain('Swarm failed (provider unavailable)');
    expect(stderr).toContain('phm doctor');
    expect(stderr).toContain('phm --debug swarm');
    expect(stderr).not.toContain('leaked.ts');
    expect(stderr).not.toContain('hiddenInternals');

    stderr = '';
    mocks.loadSwarm.mockReturnValueOnce({ id: 'sw-nosnap', goal: 'g', status: 'done', tasks: [] });
    expect(await cmdSwarm(['rollback', 'sw-nosnap', '--yes'])).toBe(1);
    expect(stderr).toContain('no rollback snapshot');
    expect(stderr).toContain('phm swarm show sw-nosnap');
    expect(stderr).not.toContain('M17');

    stderr = '';
    mocks.loadSwarm.mockReturnValueOnce({
      id: 'sw-snap', goal: 'g', status: 'done', tasks: [],
      rollback: { isRepo: true, head: 'abc123', project: '/tmp/p', ts: '2026-01-01T00:00:00Z', dirty: false },
    });
    mocks.rollbackTo.mockRejectedValueOnce(errorWithStack('index.lock exists'));
    expect(await cmdSwarm(['rollback', 'sw-snap', '--yes'])).toBe(1);
    expect(stderr).toContain('Could not roll back swarm "sw-snap"');
    expect(stderr).toContain('git status');
    expect(stderr).toContain('phm --debug swarm rollback sw-snap');
    expect(stderr).not.toContain('rollbackTo threw');
    expect(stderr).not.toContain('hiddenInternals');

    stderr = '';
    process.argv = ['node', 'phm', '--debug', 'swarm', 'rollback', 'sw-snap', '--yes'];
    mocks.loadSwarm.mockReturnValueOnce({
      id: 'sw-snap', goal: 'g', status: 'done', tasks: [],
      rollback: { isRepo: true, head: 'abc123', project: '/tmp/p', ts: '2026-01-01T00:00:00Z', dirty: false },
    });
    mocks.rollbackTo.mockRejectedValueOnce(errorWithStack('index.lock exists'));
    expect(await cmdSwarm(['rollback', 'sw-snap', '--yes'])).toBe(1);
    expect(stderr).toContain('hiddenInternals');
  });

  it('4. swarm usage errors explain why and provide exact phm commands', async () => {
    const cases: Array<[string[], string]> = [
      [[], 'phm swarm "<goal>"'],
      [['verify'], 'phm swarms'],
      [['approve'], 'phm swarm approve <id>'],
      [['rollback'], 'phm swarm rollback <id>'],
      [['show'], 'phm swarm show <id>'],
      [['--bogus'], 'phm swarm --help'],
      [['one', 'two'], 'phm swarm "<goal>"'],
    ];
    for (const [args, expected] of cases) {
      stderr = '';
      expect(await cmdSwarm(args)).toBe(2);
      expect(stderr).toContain(expected);
    }

    stderr = '';
    expect(await cmdSwarms(['show'])).toBe(2);
    expect(stderr).toContain('phm swarms show <id>');
  });
});

// ---------------------------------------------------------------------------
// 5–8. phm recall / phm learn / phm genome
// ---------------------------------------------------------------------------

describe('phm recall / phm learn / phm genome actionable errors', () => {
  it('5. genome config and module load failures remove M7/M16 wording and point to `phm config list` / `phm update`', async () => {
    mocks.loadConfig.mockImplementationOnce(() => {
      throw errorWithStack('bad config');
    });
    expect(await cmdRecall(['auth'])).toBe(1);
    expect(stderr).toContain('Could not load Phantom configuration');
    expect(stderr).toContain('phm config list');
    expect(stderr).not.toContain('hiddenInternals');

    stderr = '';
    mocks.genomeRecallLoadFail = true;
    expect(await cmdRecall(['auth'])).toBe(1);
    expect(stderr).toContain('`phm recall` could not load the genome recall module');
    expect(stderr).toContain('phm update');
    expect(stderr).not.toContain('M7');
    expect(stderr).not.toContain('recall-loader.ts');

    stderr = '';
    mocks.genomeRecallLoadFail = false;
    mocks.genomeStoreLoadFail = true;
    expect(await cmdLearn(['remember this'])).toBe(1);
    expect(stderr).toContain('`phm learn` could not load the genome store');
    expect(stderr).toContain('phm update');
    expect(stderr).not.toContain('M7');
  });

  it('6. recall and learn runtime failures give exact fixes and gate stacks behind --debug', async () => {
    mocks.recall.mockRejectedValueOnce(errorWithStack('ollama unreachable\n    at embed.ts:12:4'));
    expect(await cmdRecall(['auth'])).toBe(1);
    expect(stderr).toContain('Could not search the genome (ollama unreachable)');
    expect(stderr).toContain('--no-embeddings');
    expect(stderr).toContain('phm --debug recall');
    expect(stderr).not.toContain('embed.ts');
    expect(stderr).not.toContain('hiddenInternals');

    stderr = '';
    mocks.appendHubEntry.mockImplementationOnce(() => {
      throw errorWithStack('EACCES: denied');
    });
    expect(await cmdLearn(['use NodeNext'])).toBe(1);
    expect(stderr).toContain('~/.ashlr/genome/hub.jsonl');
    expect(stderr).toContain('phm doctor');
    expect(stderr).not.toContain('hiddenInternals');

    stderr = '';
    process.argv = ['node', 'phm', '--debug', 'learn', 'use NodeNext'];
    mocks.appendHubEntry.mockImplementationOnce(() => {
      throw errorWithStack('EACCES: denied');
    });
    expect(await cmdLearn(['use NodeNext'])).toBe(1);
    expect(stderr).toContain('hiddenInternals');
  });

  it('7. genome health, consolidate, playbook, and export failures remove internal names and gate stacks behind --debug', async () => {
    mocks.consolidateGenome.mockRejectedValueOnce(errorWithStack('corrupt jsonl'));
    expect(await cmdGenome(['consolidate'])).toBe(1);
    expect(stderr).toContain('Could not consolidate genome entries');
    expect(stderr).toContain('phm genome');
    expect(stderr).not.toContain('hiddenInternals');

    stderr = '';
    mocks.buildPlaybook.mockRejectedValueOnce(errorWithStack('corrupt index'));
    expect(await cmdGenome(['playbook', 'ship release'])).toBe(1);
    expect(stderr).toContain('Could not synthesize a playbook');
    expect(stderr).toContain('phm genome');
    expect(stderr).not.toContain('buildPlaybook failed');
    expect(stderr).not.toContain('hiddenInternals');

    stderr = '';
    mocks.genomeHealth.mockImplementationOnce(() => {
      throw errorWithStack('unreadable store');
    });
    expect(await cmdGenome([])).toBe(1);
    expect(stderr).toContain('Could not read genome health');
    expect(stderr).toContain('phm doctor');
    expect(stderr).not.toContain('genomeHealth failed');
    expect(stderr).not.toContain('hiddenInternals');

    stderr = '';
    process.argv = ['node', 'phm', '--debug', 'genome'];
    mocks.genomeHealth.mockImplementationOnce(() => {
      throw errorWithStack('unreadable store');
    });
    expect(await cmdGenome([])).toBe(1);
    expect(stderr).toContain('hiddenInternals');

    stderr = '';
    process.argv = ['node', 'phm'];
    mocks.exportGenome.mockReturnValueOnce({ ok: false, count: 0, path: '/readonly/out.json' });
    expect(await cmdGenome(['export', '/readonly/out.json'])).toBe(1);
    expect(stderr).toContain('Could not export genome to "/readonly/out.json"');
    expect(stderr).toContain('phm genome export ./genome.json');
  });

  it('8. recall and learn usage errors explain why and give exact commands', async () => {
    expect(await cmdRecall([])).toBe(2);
    expect(stderr).toContain('Missing search query for `phm recall`');
    expect(stderr).toContain('phm recall "<query>"');

    stderr = '';
    expect(await cmdRecall(['one', 'two'])).toBe(2);
    expect(stderr).toContain('phm recall "<query>"');

    stderr = '';
    expect(await cmdLearn([])).toBe(2);
    expect(stderr).toContain('Missing note text for `phm learn`');
    expect(stderr).toContain('phm learn "<text>"');

    stderr = '';
    expect(await cmdLearn(['--bogus'])).toBe(2);
    expect(stderr).toContain('phm learn --help');
  });
});

// ---------------------------------------------------------------------------
// 9–11. phm models
// ---------------------------------------------------------------------------

describe('phm models actionable errors', () => {
  it('9. missing Ollama explains why and gives install + start + doctor commands while preserving --json', async () => {
    mocks.ollamaInstalled.mockReturnValue(false);
    expect(await cmdModels(['pull', 'llama3.2', '--yes'])).toBe(1);
    expect(stderr).toContain('Ollama is not installed or not on PATH');
    expect(stderr).toContain('brew install ollama');
    expect(stderr).toContain('phm models start');
    expect(stderr).toContain('phm doctor');

    stdout = '';
    stderr = '';
    expect(await cmdModels(['start', '--json'])).toBe(1);
    expect(JSON.parse(stdout)).toEqual({ ok: false, detail: 'ollama is not installed' });
  });

  it('10. models list, pull, and start failures strip stacks by default and show them under --debug', async () => {
    mocks.listLocalModels.mockRejectedValueOnce(errorWithStack('socket closed\n    at probe.ts:4:2'));
    expect(await cmdModels([])).toBe(1);
    expect(stderr).toContain('Could not list local models (socket closed)');
    expect(stderr).toContain('phm models start');
    expect(stderr).toContain('phm --debug models');
    expect(stderr).not.toContain('probe.ts');
    expect(stderr).not.toContain('hiddenInternals');

    stderr = '';
    mocks.pullModel.mockRejectedValueOnce(errorWithStack('manifest not found'));
    expect(await cmdModels(['pull', 'bad-model', '--yes'])).toBe(1);
    expect(stderr).toContain('Could not pull model "bad-model"');
    expect(stderr).toContain('phm models start');
    expect(stderr).toContain('phm --debug models pull bad-model');
    expect(stderr).not.toContain('hiddenInternals');

    stderr = '';
    mocks.startOllama.mockRejectedValueOnce(errorWithStack('port busy'));
    expect(await cmdModels(['start'])).toBe(1);
    expect(stderr).toContain('Could not start Ollama (port busy)');
    expect(stderr).toContain('ollama serve');
    expect(stderr).toContain('phm --debug models start');
    expect(stderr).not.toContain('hiddenInternals');

    stderr = '';
    process.argv = ['node', 'phm', '--debug', 'models', 'start'];
    mocks.startOllama.mockRejectedValueOnce(errorWithStack('port busy'));
    expect(await cmdModels(['start'])).toBe(1);
    expect(stderr).toContain('hiddenInternals');
  });

  it('11. models config error and missing pull model name give exact phm commands', async () => {
    mocks.loadConfig.mockImplementationOnce(() => {
      throw errorWithStack('malformed config');
    });
    expect(await cmdModels([])).toBe(1);
    expect(stderr).toContain('Could not load Phantom configuration');
    expect(stderr).toContain('phm config list');
    expect(stderr).not.toContain('hiddenInternals');

    stderr = '';
    expect(await cmdModels(['pull'])).toBe(2);
    expect(stderr).toContain('`phm models pull` requires a model name');
    expect(stderr).toContain('phm models --help');
  });
});

// ---------------------------------------------------------------------------
// 12–13. phm new
// ---------------------------------------------------------------------------

describe('phm new actionable errors', () => {
  it('12. missing name, unknown template, and existing target dir explain why and give exact commands', async () => {
    expect(await cmdNew([])).toBe(2);
    expect(stderr).toContain('Project name is required');
    expect(stderr).toContain('phm new <name>');
    expect(stderr).toContain('phm new --list');

    stderr = '';
    mocks.getTemplate.mockReturnValueOnce(null);
    expect(await cmdNew(['demo-app', '--template', 'nonexistent'])).toBe(2);
    expect(stderr).toContain('Unknown template "nonexistent"');
    expect(stderr).toContain('phm new --list');

    stderr = '';
    const existing = makeTmpDir('phm-new-exists-');
    const dir = path.join(existing, 'demo-app');
    fs.mkdirSync(dir);
    mocks.cwd.mockReturnValue(existing);
    expect(await cmdNew(['demo-app', '--here'])).toBe(1);
    expect(stderr).toContain('Target directory already exists');
    expect(stderr).toContain('phm new demo-app-2');
    expect(stderr).toContain('ls -la');
  });

  it('13. scaffold module load and runtime failures remove M6 wording and gate stacks behind --debug', async () => {
    mocks.scaffoldLoadFail = true;
    expect(await cmdNew(['--list'])).toBe(1);
    expect(stderr).toContain('`phm new --list` could not load the project scaffold templates');
    expect(stderr).toContain('phm update');
    expect(stderr).not.toContain('M6');
    expect(stderr).not.toContain('template-loader.ts');

    stderr = '';
    mocks.scaffoldLoadFail = false;
    const base = makeTmpDir('phm-new-run-');
    mocks.cwd.mockReturnValue(base);
    mocks.scaffoldProject.mockImplementationOnce(() => {
      throw errorWithStack('disk full\n    at fs-write.ts:19:4');
    });
    expect(await cmdNew(['demo-app', '--here'])).toBe(1);
    expect(stderr).toContain('Could not scaffold project "demo-app" (disk full)');
    expect(stderr).toContain('phm doctor');
    expect(stderr).toContain('phm --debug new demo-app');
    expect(stderr).not.toContain('fs-write.ts');
    expect(stderr).not.toContain('hiddenInternals');

    stderr = '';
    process.argv = ['node', 'phm', '--debug', 'new', 'demo-app', '--here'];
    mocks.scaffoldProject.mockImplementationOnce(() => {
      throw errorWithStack('disk full');
    });
    expect(await cmdNew(['demo-app', '--here'])).toBe(1);
    expect(stderr).toContain('hiddenInternals');
  });
});

// ---------------------------------------------------------------------------
// 14–15. phm mcp
// ---------------------------------------------------------------------------

describe('phm mcp actionable errors', () => {
  it('14. mcp gateway error stays stderr-only, suggests `phm mcp doctor`, and gates stacks behind --debug', async () => {
    mocks.startGateway.mockRejectedValueOnce(errorWithStack('transport closed\n    at stdio.ts:7:2'));
    expect(await cmdMcp(['run'])).toBe(1);
    expect(stdout).toBe('');
    expect(stderr).toContain('MCP gateway failed to start (transport closed)');
    expect(stderr).toContain('phm mcp doctor');
    expect(stderr).toContain('phm --debug mcp');
    expect(stderr).not.toContain('stdio.ts');
    expect(stderr).not.toContain('hiddenInternals');

    stderr = '';
    process.argv = ['node', 'phm', '--debug', 'mcp', 'run'];
    mocks.startGateway.mockRejectedValueOnce(errorWithStack('transport closed'));
    expect(await cmdMcp(['run'])).toBe(1);
    expect(stdout).toBe('');
    expect(stderr).toContain('hiddenInternals');
  });

  it('15. mcp install target/malformed-JSON/conflict and unknown subcommand give actionable fixes', async () => {
    expect(await cmdMcp(['install', 'vscode'])).toBe(2);
    expect(stderr).toContain('Unknown MCP install target "vscode"');
    expect(stderr).toContain('phm mcp install claude');
    expect(stderr).toContain('phm wire claude');

    stderr = '';
    const dir = makeTmpDir('phm-mcp-err-');
    const badCfg = path.join(dir, 'claude.json');
    fs.writeFileSync(badCfg, '{ bad json', 'utf8');
    expect(await cmdMcp(['install', 'claude', '--config', badCfg])).toBe(1);
    expect(stderr).toContain('not valid JSON');
    expect(stderr).toContain('left unchanged');
    expect(stderr).toContain('phm mcp install claude');

    stderr = '';
    const conflictCfg = path.join(dir, 'conflict.json');
    fs.writeFileSync(conflictCfg, JSON.stringify({ mcpServers: { 'ashlr-hub': { command: 'other-bin', args: [] } } }), 'utf8');
    expect(await cmdMcp(['install', 'claude', '--config', conflictCfg])).toBe(1);
    expect(stderr).toContain('Refusing to overwrite "ashlr-hub"');
    expect(stderr).toContain('phm mcp install claude');

    stderr = '';
    expect(await cmdMcp(['bogus'])).toBe(2);
    expect(stderr).toContain('Unknown mcp subcommand "bogus"');
    expect(stderr).toContain('phm mcp help');
  });
});

// ---------------------------------------------------------------------------
// Consolidated module-unavailable messages (runs last because vi.doMock resets)
// ---------------------------------------------------------------------------

describe('consolidated module-unavailable messages across swarm and models', () => {
  it('removes M12/M15 wording, gives `phm update` fix, and gates stacks behind --debug', async () => {
    vi.resetModules();
    vi.doMock('../src/core/swarm/store.js', () => {
      throw errorWithStack('Cannot find module store.js');
    });
    vi.doMock('../src/core/swarm/runner.js', () => {
      throw errorWithStack('Cannot find module runner.js');
    });
    vi.doMock('../src/core/run/model-manager.js', () => {
      throw errorWithStack('Cannot find module model-manager.js');
    });

    try {
      const { cmdSwarm: freshSwarm, cmdSwarms: freshSwarms } = await import('../src/cli/swarm.js');
      const { cmdModels: freshModels } = await import('../src/cli/models.js');

      stderr = '';
      expect(await freshSwarms([])).toBe(1);
      expect(stderr).toContain('`phm swarms` could not load the swarm store');
      expect(stderr).toContain('phm update');
      expect(stderr).not.toContain('M12');
      expect(stderr).not.toMatch(/^\s+at /m);

      stderr = '';
      expect(await freshSwarm(['Ship feature'])).toBe(1);
      expect(stderr).toContain('`phm swarm` could not load the swarm runner');
      expect(stderr).toContain('phm update');
      expect(stderr).not.toContain('M12');
      expect(stderr).not.toMatch(/^\s+at /m);

      stderr = '';
      expect(await freshModels(['start'])).toBe(1);
      expect(stderr).toContain('`phm models start` could not load the local model manager');
      expect(stderr).toContain('phm update');
      expect(stderr).not.toContain('M15');
      expect(stderr).not.toMatch(/^\s+at /m);

      stderr = '';
      process.argv = ['node', 'phm', '--debug', 'models', 'start'];
      expect(await freshModels(['start'])).toBe(1);
      expect(stderr).toContain('`phm models start` could not load the local model manager');
      expect(stderr).toMatch(/^\s+at /m);
      expect(stderr).toContain('loadModelManager');
    } finally {
      vi.doUnmock('../src/core/swarm/store.js');
      vi.doUnmock('../src/core/swarm/runner.js');
      vi.doUnmock('../src/core/run/model-manager.js');
      vi.resetModules();
    }
  });
});
