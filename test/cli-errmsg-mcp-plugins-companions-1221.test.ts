/**
 * Actionable refusals for `phm mcp`, `phm plugins`, `phm companions`,
 * `phm best-of-n` and `phm demo`: each names what happened, why, and the
 * exact command that fixes it. Source exceptions and stack frames stay out of
 * the default output and appear only under `phm --debug`.
 *
 * Unit-only: every verb runs in-process against a temp HOME, with the server
 * and gateway entry points stubbed so nothing listens on stdio.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

let home: string;
const originalArgv = process.argv;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'phm-errmsg-1221-'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  vi.stubEnv('ASHLR_HOME', join(home, '.ashlr'));
  vi.stubEnv('NO_COLOR', '1');
});

afterEach(() => {
  process.argv = originalArgv;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

function captureStderr(): { text: () => string; calls: string[] } {
  const calls: string[] = [];
  vi.spyOn(process.stderr, 'write').mockImplementation(chunk => { calls.push(String(chunk)); return true; });
  vi.spyOn(console, 'error').mockImplementation((...parts: unknown[]) => { calls.push(parts.map(String).join(' ') + '\n'); });
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  return { calls, text: () => calls.join('') };
}

function debugArgv(...rest: string[]): void {
  process.argv = [originalArgv[0]!, originalArgv[1]!, '--debug', ...rest];
}

// The MCP server modules are large imports; give a loaded CI host room.
describe('phm mcp', { timeout: 60_000 }, () => {
  it('suggests the closest subcommand for a typo', async () => {
    const { cmdMcp } = await import('../src/cli/mcp.js');
    const err = captureStderr();
    expect(await cmdMcp(['instal'])).toBe(2);
    expect(err.text()).toContain('Unknown mcp subcommand: instal. Did you mean `phm mcp install`?');
    expect(err.text()).toContain('Run `phm mcp --help`');
  });

  it('names the refused gateway flag and the command that starts it', async () => {
    const { cmdMcp } = await import('../src/cli/mcp.js');
    const err = captureStderr();
    expect(await cmdMcp(['run', '--lazzy'])).toBe(2);
    expect(await cmdMcp(['--lazy', '--lazy'])).toBe(2);
    const text = err.text();
    expect(text).toContain('Why: --lazzy is not an option of `phm mcp run`');
    expect(text).toContain('Why: --lazy was given more than once');
    expect(text).toContain('Fix: start it as `phm mcp` (or `phm mcp --lazy`');
  });

  it.each(['fleet', 'context', 'docs'])('names the extra argument `phm mcp %s` refused', async verb => {
    const { cmdMcp } = await import('../src/cli/mcp.js');
    const err = captureStderr();
    expect(await cmdMcp([verb, '--watch'])).toBe(2);
    expect(err.calls[0]).toBe(`Usage: phm mcp ${verb}\n`);
    expect(err.text()).toContain(`Why: \`phm mcp ${verb}\` takes no arguments, got: --watch.`);
    expect(err.text()).toContain(`\`phm mcp ${verb} --help\``);
  });

  it.each([
    ['fleet', '../src/mcp/fleet-server.js', 'startFleetServer'],
    ['context', '../src/mcp/context-server.js', 'startContextServer'],
    ['docs', '../src/mcp/docs-server.js', 'startDocsServer'],
  ] as const)('explains a `phm mcp %s` startup failure without the source exception', async (verb, modulePath, entry) => {
    const adapter = await import(modulePath) as Record<string, () => Promise<void>>;
    vi.spyOn(adapter, entry).mockRejectedValue(new Error('private-startup-detail'));
    const { cmdMcp } = await import('../src/cli/mcp.js');
    const err = captureStderr();
    expect(await cmdMcp([verb])).toBe(1);
    expect(err.calls[0]).toBe(`[phm mcp ${verb}] server unavailable\n`);
    expect(err.text()).toContain('Fix: if this install is incomplete or stale, run `phm update`');
    expect(err.text()).toContain(`rerun with \`phm --debug mcp ${verb}\``);
    expect(err.text()).not.toContain('private-startup-detail');
    expect(err.text()).not.toMatch(/^\s+at /m);
  });

  it('prints the cause and stack of a server failure only under --debug', async () => {
    const adapter = await import('../src/mcp/docs-server.js');
    vi.spyOn(adapter, 'startDocsServer').mockRejectedValue(new Error('private-startup-detail'));
    const { cmdMcp } = await import('../src/cli/mcp.js');
    const err = captureStderr();
    debugArgv('mcp', 'docs');
    expect(await cmdMcp(['docs'])).toBe(1);
    expect(err.text()).toContain('cause: private-startup-detail');
    expect(err.text()).toMatch(/^\s+at /m);
  });

  it('points a gateway start failure at phm mcp doctor and keeps the stack under --debug', async () => {
    const registry = await import('../src/core/mcp-registry.js');
    vi.spyOn(registry, 'discoverMcpServersAsync').mockResolvedValue({ servers: [] } as never);
    const gateway = await import('../src/core/mcp-gateway.js');
    vi.spyOn(gateway, 'startGateway').mockRejectedValue(new Error('stdio closed'));
    const { cmdMcp } = await import('../src/cli/mcp.js');
    const err = captureStderr();
    expect(await cmdMcp([])).toBe(1);
    expect(err.text()).toContain('[ashlr mcp] gateway error: stdio closed');
    expect(err.text()).toContain('Fix: run `phm mcp doctor`');
    expect(err.text()).toContain('`phm --debug mcp`');
    expect(err.text()).not.toMatch(/^\s+at /m);
  });
});

describe('phm plugins', () => {
  it('points a missing plugin at the full listing and the scaffold command', async () => {
    const { cmdPlugins } = await import('../src/cli/plugins.js');
    const err = captureStderr();
    expect(await cmdPlugins(['info', 'ghost'])).toBe(1);
    expect(err.text()).toContain('no plugin named "ghost" under ~/.ashlr/plugins/');
    expect(err.text()).toContain('phm plugins list --all');
    expect(err.text()).toContain('phm plugins init ghost');
  });

  it('turns an invalid plugin name into a valid one to re-run with', async () => {
    const { cmdPlugins } = await import('../src/cli/plugins.js');
    const err = captureStderr();
    expect(await cmdPlugins(['init', 'My_Scanner'])).toBe(2);
    expect(await cmdPlugins(['init', '123'])).toBe(2);
    expect(err.text()).toContain('"My_Scanner" is not a valid plugin name');
    expect(err.text()).toContain('Re-run: phm plugins init my-scanner');
    expect(err.text()).toContain('Example: phm plugins init my-scanner');
  });

  it('suggests the closest capability', async () => {
    const { cmdPlugins } = await import('../src/cli/plugins.js');
    const err = captureStderr();
    expect(await cmdPlugins(['init', 'demo-plugin', '--capability', 'scaner'])).toBe(2);
    expect(err.text()).toContain('--capability "scaner" is not a plugin capability; use one of: scanner');
    expect(err.text()).toContain('Re-run: phm plugins init demo-plugin --capability scanner');
  });

  it('suggests the closest subcommand for a typo', async () => {
    const { cmdPlugins } = await import('../src/cli/plugins.js');
    const err = captureStderr();
    expect(await cmdPlugins(['enabel'])).toBe(2);
    expect(err.text()).toContain('Unknown plugins subcommand: enabel. Did you mean `phm plugins enable`?');
  });
});

describe('phm companions', () => {
  it('suggests the closest option for a typo', async () => {
    const { cmdCompanions } = await import('../src/cli/companions.js');
    const err = captureStderr();
    expect(await cmdCompanions(['--bindir', '/x'])).toBe(2);
    expect(err.text()).toContain('Unknown companions argument: --bindir. Did you mean --bin-dir?');
    expect(err.text()).toContain('`phm companions --help`');
  });

  it('offers the absolute form of a relative path, and an example when the value is missing', async () => {
    const { cmdCompanions } = await import('../src/cli/companions.js');
    const err = captureStderr();
    expect(await cmdCompanions(['--bin-dir', 'bin'])).toBe(2);
    expect(await cmdCompanions(['--locus-bin'])).toBe(2);
    expect(err.text()).toContain('--bin-dir requires an absolute path, got: bin.');
    expect(err.text()).toContain(`Re-run with the full path: phm companions --bin-dir ${resolve('bin')}`);
    expect(err.text()).toContain('Example: phm companions --locus-bin "$(command -v locus)"');
  });

  it('says which kind of path an option needs when it does not exist', async () => {
    const { cmdCompanions } = await import('../src/cli/companions.js');
    const err = captureStderr();
    const folder = join(home, 'tools');
    mkdirSync(folder);
    expect(await cmdCompanions(['--locus-bin', folder])).toBe(2);
    expect(err.text()).toContain('no such file, so every companion would report missing');
    expect(err.text()).toContain('a folder of executables with --bin-dir');
  });
});

describe('phm best-of-n', { timeout: 60_000 }, () => {
  it('lists the commands that find a valid work item id', async () => {
    const backlog = await import('../src/core/portfolio/backlog.js');
    vi.spyOn(backlog, 'loadBacklog').mockReturnValue({ items: [] } as never);
    const { cmdBestOfN } = await import('../src/cli/best-of-n.js');
    const err = captureStderr();
    expect(await cmdBestOfN(['wi-missing'])).toBe(2);
    expect(err.text()).toContain("work item 'wi-missing' is not in the backlog (0 items loaded)");
    expect(err.text()).toContain('`phm backlog --json`');
    expect(err.text()).toContain('`phm backlog refresh`');
  });

  it('explains a backlog read failure with a fix and the --debug rerun', async () => {
    const backlog = await import('../src/core/portfolio/backlog.js');
    vi.spyOn(backlog, 'loadBacklog').mockImplementation(() => { throw new Error('backlog.json is truncated'); });
    const { cmdBestOfN } = await import('../src/cli/best-of-n.js');
    const err = captureStderr();
    expect(await cmdBestOfN(['wi 1'])).toBe(2);
    expect(err.text()).toContain('Could not read the backlog to resolve the work item: backlog.json is truncated');
    expect(err.text()).toContain('Fix: Rebuild it with `phm backlog refresh`');
    expect(err.text()).toContain('`phm --debug best-of-n "wi 1"`');
    expect(err.text()).not.toMatch(/^\s+at /m);
  });
});

describe('phm demo', { timeout: 60_000 }, () => {
  it('says nothing ran when the sandbox cannot be set up, with the checks that fix it', async () => {
    const sandbox = await import('../src/cli/demo-sandbox.js');
    vi.spyOn(sandbox, 'makeDemoContext').mockImplementation(() => { throw new Error('mkdtemp failed'); });
    const { cmdDemo } = await import('../src/cli/demo.js');
    const err = captureStderr();
    expect(await cmdDemo([])).toBe(1);
    expect(err.text()).toContain('Could not set up the throwaway demo sandbox, so nothing was run or changed: mkdtemp failed');
    expect(err.text()).toContain('`git --version`');
    expect(err.text()).toContain('`phm --debug demo`');
  });
});
