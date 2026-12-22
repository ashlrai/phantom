/**
 * Actionable usage and failure messages for verbs that used to print a bare
 * one-liner (autopilot, comms, invent, friction, vision, steward, map edges,
 * director, tui, leader run): each names what happened, why and the command
 * that fixes it. Hermetic: temp HOME, mocked config, no network, no model.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const originalHome = process.env['HOME'];
const originalUserProfile = process.env['USERPROFILE'];
let tmp: string;
let stderr: string[];

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'phm-misc-errmsg-'));
  process.env['HOME'] = tmp;
  process.env['USERPROFILE'] = tmp;
  stderr = [];
  vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => { stderr.push(a.map(String).join(' ') + '\n'); });
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.resetModules();
});

afterEach(() => {
  vi.doUnmock('../src/core/config.js');
  if (originalHome === undefined) delete process.env['HOME']; else process.env['HOME'] = originalHome;
  if (originalUserProfile === undefined) delete process.env['USERPROFILE']; else process.env['USERPROFILE'] = originalUserProfile;
  fs.rmSync(tmp, { recursive: true, force: true });
  vi.restoreAllMocks();
});

const err = () => stderr.join('');

describe('autopilot', () => {
  it('names the checkout and the --repo fix when no origin remote exists', async () => {
    const { cmdAutopilot } = await import('../src/cli/autopilot.js');
    expect(await cmdAutopilot(['7', '--checkout', tmp])).toBe(2);
    expect(err()).toContain(tmp);
    expect(err()).toContain('phm autopilot <pr> --repo owner/name');
    expect(err()).toContain('git remote add origin');
  });
});

describe('comms', () => {
  it('suggests the nearest subcommand for a typo and keeps the usage line', async () => {
    const { cmdComms } = await import('../src/cli/comms.js');
    expect(await cmdComms(['sned-test'])).toBe(2);
    expect(err()).toContain('unknown comms subcommand: sned-test (did you mean send-test?)');
    expect(err()).toContain('Usage: phm comms <inbox|');
  });

  it('shows a working example when ask has no -o option', async () => {
    const { cmdComms } = await import('../src/cli/comms.js');
    expect(await cmdComms(['ask', 'Ship it?'])).toBe(2);
    expect(err()).toContain('phm comms ask "Ship it?" -o "yes" -o "no"');
  });
});

describe('invent', () => {
  it.each([
    [['--n', '0'], '--n needs a whole number of 1 or more (got "0")'],
    [['--n'], '--n needs a whole number of 1 or more.'],
    [['--direction'], '--direction needs a value'],
    [['--bogus'], 'unknown flag --bogus. Fix: run `phm invent --help`'],
  ])('%j explains the fix', async (args, text) => {
    const { cmdInvent } = await import('../src/cli/invent.js');
    expect(await cmdInvent(args)).toBe(2);
    expect(err()).toContain(text);
  });
});

describe('friction note', () => {
  it('says which part is missing and shows the full command', async () => {
    const { cmdFriction } = await import('../src/cli/friction.js');
    expect(await cmdFriction(['note', '--runs-dir', tmp])).toBe(2);
    expect(err()).toContain('a friction item id is missing');
    stderr = [];
    expect(await cmdFriction(['note', 'item-1', '--runs-dir', tmp])).toBe(2);
    expect(err()).toContain('--status is missing');
    expect(err()).toContain('phm friction note <item-id> --status open|in-progress|fixed|wontfix');
  });
});

describe('vision set / steward schedule / map edges', () => {
  it('vision set with nothing to change shows an example', async () => {
    const { cmdVision } = await import('../src/cli/vision.js');
    expect(await cmdVision(['set'])).toBe(2);
    expect(err()).toContain('vision set has nothing to change');
    expect(err()).toContain('phm vision set --north-star');
  });

  it.each([[['schedule', '--hour', '25'], 'got "25"'], [['schedule', '--hour'], 'but none was given']])('steward %j', async (args, text) => {
    const { cmdSteward } = await import('../src/cli/steward.js');
    expect(await cmdSteward(args)).toBe(2);
    expect(err()).toContain('--hour needs a whole hour from 0 to 23');
    expect(err()).toContain(text);
  });

  it('map edges --since with --minutes says to use one and how', async () => {
    const { cmdMap } = await import('../src/cli/map.js');
    expect(await cmdMap(['edges', '--since', '1h', '--minutes', '5'])).toBe(2);
    expect(err()).toContain('phm map edges --minutes 30');
  });
});

describe('config and module failures', () => {
  it('director and tui point at the config file and `phm config list` when the config will not load', async () => {
    vi.doMock('../src/core/config.js', async (orig) => ({
      ...(await orig<typeof import('../src/core/config.js')>()),
      loadConfig: () => { throw new Error('bad json'); },
    }));
    const { cmdDirector } = await import('../src/cli/director.js');
    expect(await cmdDirector([])).toBe(1);
    expect(err()).toContain('Could not load Phantom configuration (bad json)');
    expect(err()).toContain('phm config list');
  });

  it('tui reports the same config message', async () => {
    vi.doMock('../src/core/config.js', async (orig) => ({
      ...(await orig<typeof import('../src/core/config.js')>()),
      loadConfig: () => { throw new Error('bad json'); },
    }));
    const { cmdTui } = await import('../src/cli/tui.js');
    expect(await cmdTui([])).toBe(1);
    expect(err()).toContain('error: Could not load Phantom configuration (bad json)');
  });
});

describe('leader run --dry-run', () => {
  it('names the missing prompt file and the working command', async () => {
    const { runLeaderCli } = await import('../src/cli/leader.js');
    const missing = path.join(tmp, 'nope.md');
    expect(await runLeaderCli(['run', '--seat', 'auto', '--prompt-file', missing, '--dry-run'])).toBe(2);
    expect(err()).toContain(`Prompt file not found: ${missing}`);
    expect(err()).toContain('phm leader run --seat auto --prompt-file ./prompt.md --dry-run');
  });
});
