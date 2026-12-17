import { afterEach, describe, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:net';
import { describeListenError, parsePortArg } from '../src/cli/port.js';
import { parseVerseArgs } from '../src/cli/verse.js';

vi.mock('../src/core/config.js', () => ({ loadConfig: () => ({}) }));
const startServerMock = vi.fn();
vi.mock('../src/core/web/server.js', () => ({ startServer: (...a: unknown[]) => startServerMock(...a) }));

describe('parsePortArg', () => {
  it('accepts 1..65535', () => {
    expect(parsePortArg('1', 'serve')).toEqual({ n: 1 });
    expect(parsePortArg('4317', 'serve')).toEqual({ n: 4317 });
    expect(parsePortArg('65535', 'serve')).toEqual({ n: 65535 });
  });

  it.each(['0', '65536', '99999', 'abc', '12abc', '-1', '1.5', ''])('rejects %j', (raw) => {
    expect(parsePortArg(raw, 'serve')).toEqual({
      error: 'Invalid --port value. Use a whole number from 1 to 65535. Run `phm serve --port 7878`.',
    });
  });

  it('reports a missing value', () => {
    expect(parsePortArg(undefined, 'console')).toEqual({
      error: 'The --port flag is missing its value. Use a port from 1 to 65535. Run `phm console --port 7878`.',
    });
  });

  it('verse parser returns a usage error (exit 2) for an out-of-range port', () => {
    expect(parseVerseArgs(['--port', '99999'])).toEqual({
      error: 'Invalid --port value. Use a whole number from 1 to 65535. Run `phm verse --port 7878`.',
      code: 2,
    });
  });
});

describe('describeListenError', () => {
  let holder: Server | null = null;
  afterEach(async () => {
    if (holder) await new Promise<void>((r) => holder!.close(() => r()));
    holder = null;
  });

  it('maps a real EADDRINUSE bind failure to an actionable message', async () => {
    holder = createServer();
    await new Promise<void>((r) => holder!.listen(0, '127.0.0.1', () => r()));
    const port = (holder.address() as { port: number }).port;
    const second = createServer();
    const err = await new Promise<unknown>((resolve) => {
      second.once('error', resolve);
      second.listen(port, '127.0.0.1');
    });
    expect(describeListenError(err, port, 'verse')).toBe(
      `Phantom could not start on port ${port} because another process is using it. Run \`phm verse --port ${port === 7878 ? 7879 : 7878}\` to try another port.`,
    );
  });

  it('maps EACCES and ignores unknown errors', () => {
    expect(describeListenError(Object.assign(new Error('x'), { code: 'EACCES' }), 80, 'console')).toBe(
      'Phantom could not start on port 80 because the operating system denied access. Run `phm console --port 7878` to try another port.',
    );
    expect(describeListenError(new Error('boom'), 80, 'serve')).toBeNull();
    expect(describeListenError(undefined, 80, 'serve')).toBeNull();
  });
});

describe('serve/verse startup failures', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    startServerMock.mockReset();
  });

  for (const cmd of ['serve', 'verse'] as const) {
    it(`phm ${cmd} prints a one-line EADDRINUSE message and exits 1`, async () => {
      startServerMock.mockRejectedValue(
        Object.assign(new Error('listen EADDRINUSE: address already in use 127.0.0.1:4555'), { code: 'EADDRINUSE' }),
      );
      const errors: string[] = [];
      vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => { errors.push(a.join(' ')); });
      vi.spyOn(console, 'log').mockImplementation(() => {});
      const run = cmd === 'serve'
        ? (await import('../src/cli/serve.js')).cmdServe
        : (await import('../src/cli/verse.js')).cmdVerse;
      const code = await run(cmd === 'serve' ? ['--port', '4555'] : ['--port', '4555', '--no-open', '--no-accounts']);
      expect(code).toBe(1);
      expect(errors.join('\n')).toContain(
        `Phantom could not start on port 4555 because another process is using it. Run \`phm ${cmd} --port 7878\` to try another port.`,
      );
      expect(errors.join('\n')).not.toContain('EADDRINUSE');
    });

    it(`phm ${cmd} --port 99999 exits 2 without starting a server`, async () => {
      const errors: string[] = [];
      vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => { errors.push(a.join(' ')); });
      const run = cmd === 'serve'
        ? (await import('../src/cli/serve.js')).cmdServe
        : (await import('../src/cli/verse.js')).cmdVerse;
      expect(await run(['--port', '99999'])).toBe(2);
      expect(errors.join('\n')).toContain(`Invalid --port value. Use a whole number from 1 to 65535. Run \`phm ${cmd} --port 7878\`.`);
      expect(startServerMock).not.toHaveBeenCalled();
    });
  }

  it('prints the startup error and exact debug invocation without stack frames', async () => {
    startServerMock.mockRejectedValue(new Error('unexpected failure\n    at child-process.js:1:2'));
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { cmdConsole } = await import('../src/cli/verse.js');
    expect(await cmdConsole(['--port', '4555'])).toBe(1);
    const message = errors.mock.lastCall?.[0];
    expect(message).toContain('unexpected failure');
    expect(message).toContain('phm --debug console --port 4555');
    expect(message).not.toContain('child-process.js');
  });
});
