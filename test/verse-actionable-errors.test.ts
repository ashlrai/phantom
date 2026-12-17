import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cmdConsole, cmdVerse } from '../src/cli/verse.js';

const mocks = vi.hoisted(() => ({
  configModuleError: null as Error | null,
  serverModuleError: null as Error | null,
  startServer: vi.fn(),
  startRemoteRuntime: vi.fn(),
  sendRemoteAdminCommand: vi.fn(),
}));

vi.mock('../src/core/config.js', () => ({
  get loadConfig() {
    if (mocks.configModuleError) throw mocks.configModuleError;
    return () => ({});
  },
}));
vi.mock('../src/core/web/server.js', () => ({
  get startServer() {
    if (mocks.serverModuleError) throw mocks.serverModuleError;
    return mocks.startServer;
  },
}));
vi.mock('../src/core/web/remote-runtime.js', () => ({ startRemoteRuntime: mocks.startRemoteRuntime }));
vi.mock('../src/core/web/remote-admin.js', () => ({ sendRemoteAdminCommand: mocks.sendRemoteAdminCommand }));
vi.mock('../src/core/verse/self-surface.js', () => ({ publishSelfSurfaceEndpoint: vi.fn() }));

const statusCommand = 'phm verse remote status --config "$HOME/.ashlr/verse-remote.json"';
const close = vi.fn(async () => {});
const originalArgv = process.argv;
let stderr: string[];

beforeEach(() => {
  stderr = [];
  vi.spyOn(console, 'error').mockImplementation((message: string) => stderr.push(message));
  vi.spyOn(console, 'log').mockImplementation(() => {});
  mocks.startServer.mockResolvedValue({ url: 'http://127.0.0.1:7777', close });
});

afterEach(() => {
  process.argv = originalArgv;
  vi.restoreAllMocks();
  vi.resetAllMocks();
  mocks.configModuleError = null;
  mocks.serverModuleError = null;
});

describe('console launch errors', () => {
  it.each([
    { args: ['--accounts-poll'], reason: 'Use 30 to 3600 seconds', command: 'phm console --accounts-poll 30' },
    { args: ['--accounts-poll', '3601'], reason: 'Use 30 to 3600 seconds', command: 'phm console --accounts-poll 30' },
    { args: ['--accounts-idle', 'wrong'], reason: 'Use 1 to 720 minutes', command: 'phm console --accounts-idle 5' },
    { args: ['--accounts-idle', '721'], reason: 'Use 1 to 720 minutes', command: 'phm console --accounts-idle 5' },
    { args: ['--remote-config', '--json'], reason: 'needs the path to your private gateway JSON file', command: 'phm console --remote-config "$HOME/.ashlr/verse-remote.json"' },
    { args: ['--jsn'], reason: 'Unknown flag --jsn', command: 'phm console --help' },
    { args: ['--desktop-token-handoff'], reason: 'requires both --json and --remote-config', command: 'phm console' },
  ])('explains $args before starting the console', async ({ args, reason, command }) => {
    expect(await cmdConsole(args)).toBe(2);
    expect(stderr.join('\n')).toContain(reason);
    expect(stderr.join('\n')).toContain(`\`${command}\``);
    expect(mocks.startServer).not.toHaveBeenCalled();
  });

  it.each([
    { field: 'configModuleError', component: 'configuration' },
    { field: 'serverModuleError', component: 'web server' },
  ] as const)('gives install instructions if the $component module fails to load', async ({ field, component }) => {
    mocks[field] = new Error('module missing\n    at private-path.js:1:1');
    expect(await cmdVerse(['--no-open'])).toBe(1);
    expect(stderr).toEqual([expect.stringContaining(`${component} module failed to load`)]);
    expect(stderr[0]).toContain('`npm ci && npm run build`');
    expect(stderr[0]).toContain('`npm install -g @ashlr/phantom`');
    expect(stderr[0]).not.toContain('private-path.js');
    expect(mocks.startServer).not.toHaveBeenCalled();
  });

  it.each([false, true])('reports a private config parse error with debug=%s', async (debug) => {
    process.argv = ['node', 'phm', ...(debug ? ['--debug'] : []), 'verse'];
    const error = new SyntaxError('Unexpected token in "private-config-fragment"');
    error.stack = `SyntaxError: ${error.message}\n    at JSON.parse (<anonymous>)`;
    mocks.startRemoteRuntime.mockRejectedValue(error);
    expect(await cmdVerse(['--json', '--no-open', '--remote-config', 'private.json'])).toBe(1);
    expect(stderr[0]).toContain('Phone gateway could not start. The gateway config could not be parsed as JSON.');
    expect(stderr[0]).toContain('`phm verse remote status --config <file>`');
    expect(stderr.join('\n')).not.toContain('private-config-fragment');
    expect(stderr.slice(1)).toEqual(debug ? ['    at JSON.parse (<anonymous>)'] : []);
    expect(console.log).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledOnce();
  });
});

describe('phone gateway command errors', () => {
  const id = '12345678-1234-4234-8234-123456789abc';

  it.each([
    { args: ['status', '--config'], reason: 'needs one private config path', command: statusCommand },
    { args: ['unknown'], reason: 'Unknown phone gateway action', command: 'phm verse remote status --config <path>' },
    { args: ['invite', 'fake-subject-123', 'write'], reason: 'needs a valid Access subject and an optional scope', command: 'phm verse remote invite <Access-subject> read' },
    { args: ['approve', 'bad'], reason: 'needs exactly one valid ID', command: 'phm verse remote pending' },
    { args: ['revoke'], reason: 'needs exactly one valid ID', command: 'phm verse remote devices' },
    { args: ['devices', 'extra'], reason: 'takes no arguments', command: 'phm verse remote devices' },
    { args: ['invite', 'fake-subject-123'], reason: 'local confirmation was not entered', command: 'phm verse remote invite <Access-subject> read' },
    { args: ['invite', 'fake-subject-123', 'act'], reason: 'local confirmation was not entered', command: 'phm verse remote invite <Access-subject> act' },
    { args: ['approve', id], reason: 'local confirmation was not entered', command: 'phm verse remote approve <id>' },
  ])('explains $args without contacting the operator socket', async ({ args, reason, command }) => {
    vi.spyOn(process, 'stdin', 'get').mockReturnValue({ isTTY: false } as typeof process.stdin);
    expect(await cmdVerse(['remote', ...args])).toBe(2);
    expect(stderr.join('\n')).toContain(reason);
    expect(stderr.join('\n')).toContain(command);
    expect(stderr.join('\n')).not.toContain('fake-subject-123');
    expect(mocks.sendRemoteAdminCommand).not.toHaveBeenCalled();
  });

  it('points to the read-only diagnosis when the operator socket is unavailable', async () => {
    mocks.sendRemoteAdminCommand.mockRejectedValue(new Error('socket unavailable'));
    expect(await cmdConsole(['remote', 'pending'])).toBe(1);
    expect(stderr).toEqual([expect.stringContaining('could not reach the phone gateway operator socket')]);
    expect(stderr[0]).toContain(`\`${statusCommand}\``);
    expect(console.log).not.toHaveBeenCalled();
  });
});
