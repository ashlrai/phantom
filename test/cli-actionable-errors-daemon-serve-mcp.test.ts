/**
 * Actionable failure messages for `phm daemon`, `phm serve` and `phm mcp`.
 *
 * Each message must say what happened and give the exact command that fixes
 * it, without leaking source paths or internal milestone numbers. Module load
 * failures are simulated with vi.doMock factories that throw, so nothing here
 * touches a real install, the real home directory or the network.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const originalHome = process.env['HOME'];
const originalUserProfile = process.env['USERPROFILE'];
let tmpHome: string;

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'phm-actionable-errors-'));
  process.env['HOME'] = tmpHome;
  process.env['USERPROFILE'] = tmpHome;
  delete process.env['ASHLR_IN_DAEMON'];
  delete process.env['ASHLR_IN_SWARM'];
  vi.resetModules();
});

afterEach(() => {
  for (const id of [
    '../src/core/config.js',
    '../src/core/daemon/loop.js',
    '../src/core/daemon/state.js',
    '../src/core/daemon/service.js',
    '../src/core/web/server.js',
  ]) vi.doUnmock(id);
  if (originalHome === undefined) delete process.env['HOME'];
  else process.env['HOME'] = originalHome;
  if (originalUserProfile === undefined) delete process.env['USERPROFILE'];
  else process.env['USERPROFILE'] = originalUserProfile;
  fs.rmSync(tmpHome, { recursive: true, force: true });
  vi.restoreAllMocks();
});

async function capture(run: () => Promise<number>): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((...v: unknown[]) => { out.push(v.map(String).join(' ')); });
  vi.spyOn(console, 'error').mockImplementation((...v: unknown[]) => { err.push(v.map(String).join(' ')); });
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
    out.push(String(chunk));
    return true;
  });
  const code = await run();
  return { code, out: out.join('\n'), err: err.join('\n') };
}

function missing(): never {
  throw new Error('Cannot find module /opt/phantom/dist/core/x.js');
}

/** A partial install is reported as one fix, never as source paths or milestones. */
function expectInstallFix(text: string, command: string): void {
  expect(text).toContain(`\`${command}\` could not load part of Phantom`);
  expect(text).toContain('Run `phm update` (from a source checkout: `npm ci && npm run build`), then retry.');
  expect(text).not.toMatch(/src\/core|module not (yet )?built|\bM\d{2}\b/);
}

describe('phm daemon: a module that fails to load names the repair command', () => {
  it.each([
    { args: ['start', '--once'], mod: '../src/core/daemon/loop.js', command: 'phm daemon start' },
    { args: ['start', '--once'], mod: '../src/core/config.js', command: 'phm daemon start' },
    { args: ['stop'], mod: '../src/core/daemon/loop.js', command: 'phm daemon stop' },
    { args: ['status'], mod: '../src/core/daemon/state.js', command: 'phm daemon status' },
    { args: ['uninstall'], mod: '../src/core/daemon/service.js', command: 'phm daemon uninstall' },
    { args: ['service-status'], mod: '../src/core/daemon/service.js', command: 'phm daemon service-status' },
  ])('$command with $mod missing', async ({ args, mod, command }) => {
    vi.doMock(mod, missing);
    const { cmdDaemon } = await import('../src/cli/daemon.js');

    const result = await capture(() => cmdDaemon(args));

    expect(result.code).toBe(1);
    expectInstallFix(result.err, command);
    expect(result.err).toContain('No state was changed.');
  });
});

describe('phm serve: actionable startup failures', () => {
  it('reports a partial install without dumping the import error', async () => {
    vi.doMock('../src/core/web/server.js', missing);
    const { cmdServe } = await import('../src/cli/serve.js');

    const result = await capture(() => cmdServe(['--port', '7999']));

    expect(result.code).toBe(1);
    expectInstallFix(result.err, 'phm serve');
    expect(result.err).toContain('Run `phm --debug serve` to see the cause.');
    expect(result.err).not.toContain('/opt/phantom/dist');
  });

  it('turns an unreadable config into a fix instead of an uncaught throw', async () => {
    const startServer = vi.fn();
    vi.doMock('../src/core/config.js', () => ({
      loadConfig: () => { throw new SyntaxError('Unexpected token } in JSON at position 12.'); },
    }));
    vi.doMock('../src/core/web/server.js', () => ({ startServer }));
    const { cmdServe } = await import('../src/cli/serve.js');

    const result = await capture(() => cmdServe(['--port', '7999']));

    expect(result.code).toBe(1);
    expect(result.err).toContain('`phm serve` could not read your config: Unexpected token } in JSON at position 12.');
    expect(result.err).toContain('The server was not started.');
    expect(result.err).toContain('check it loads with `phm config list`');
    expect(startServer).not.toHaveBeenCalled();
  });
});

describe('phm mcp: actionable install and settings failures', () => {
  it('names the valid install targets and the command to run', async () => {
    const { cmdMcp } = await import('../src/cli/mcp.js');

    const result = await capture(() => cmdMcp(['install']));

    expect(result.code).toBe(2);
    expect(result.err).toContain('`phm mcp install` needs a target: `claude` (Claude Code) or `ashlrcode`.');
    expect(result.err).toContain('Run `phm mcp install claude`');
  });

  it('says nothing changed and how to recover when the target config is malformed', async () => {
    const { cmdMcp } = await import('../src/cli/mcp.js');
    const target = path.join(tmpHome, 'claude.json');
    fs.writeFileSync(target, '{ "mcpServers": { ', 'utf8');

    const result = await capture(() => cmdMcp(['install', 'claude', '--config', target]));

    expect(result.code).toBe(1);
    expect(result.err).toContain(`refusing to write: ${target} is not valid JSON, so nothing was changed.`);
    expect(result.err).toContain('restore its .bak copy if one exists');
    expect(result.err).toContain('`phm mcp install claude --config <path>`');
  });

  it('names the settings file and the move-aside command when settings.json is malformed', async () => {
    const { cmdMcp } = await import('../src/cli/mcp.js');
    fs.mkdirSync(path.join(tmpHome, '.ashlr'), { recursive: true });
    fs.writeFileSync(path.join(tmpHome, '.ashlr', 'settings.json'), '[1, 2]', 'utf8');

    const result = await capture(() => cmdMcp(['ecosystem', '--json']));

    expect(result.code).toBe(1);
    const payload = JSON.parse(result.out.trim().split('\n').at(-1)!) as { ok: boolean; error: string };
    expect(payload.ok).toBe(false);
    expect(payload.error).toContain('Cannot read existing MCP settings in ~/.ashlr/settings.json safely');
    expect(payload.error).toContain('No settings were changed.');
    expect(payload.error).toContain('`mv ~/.ashlr/settings.json ~/.ashlr/settings.json.bad`, then re-run `phm mcp ecosystem`');
  });

  it('suggests the closest subcommand and points at phm mcp --help', async () => {
    const { cmdMcp } = await import('../src/cli/mcp.js');

    const result = await capture(() => cmdMcp(['instal']));

    expect(result.code).toBe(2);
    expect(result.err).toContain('Unknown mcp subcommand: instal. Did you mean `phm mcp install`?');
    expect(result.err).toContain('Run `phm mcp --help` to see every subcommand.');
  });
});
