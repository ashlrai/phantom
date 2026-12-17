/**
 * `phm inbox` on an install whose proposal store module is missing.
 *
 * Kept in its own file (its own worker): once the store's lazy import has
 * failed in a process, Node 22's loader keeps returning that failure even
 * after vi.doUnmock + vi.resetModules, which would poison the apply/merge
 * cases in inbox-actionable-errors.test.ts that need a working store.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const { loadConfigSpy } = vi.hoisted(() => ({ loadConfigSpy: vi.fn() }));

vi.mock('../src/core/config.js', () => ({ loadConfig: () => loadConfigSpy() }));

const origHome = process.env.HOME;
let tmpHome: string;

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ashlr-inbox-store-home-'));
  process.env.HOME = tmpHome;
  loadConfigSpy.mockReset();
});

afterEach(() => {
  fs.rmSync(tmpHome, { recursive: true, force: true });
  process.env.HOME = origHome;
  vi.restoreAllMocks();
  vi.doUnmock('../src/core/inbox/store.js');
  vi.resetModules();
});

type Cmd = (args: string[]) => Promise<number>;
interface Refusal { ok: boolean; error: string; next?: string; status?: string }

async function run(args: string[], cmd: Cmd) {
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  const code = await cmd(args);
  const out = log.mock.calls.map(c => String(c[0])).join('\n');
  const errs = err.mock.calls.map(c => String(c[0])).join('\n');
  log.mockRestore();
  err.mockRestore();
  write.mockRestore();
  return { code, out, errs };
}

const json = (out: string): Refusal => JSON.parse(out) as Refusal;

const INTERNALS = /M23|M47|not yet built|src\/core|\.ts\b|\n\s+at /;
const REINSTALL = 'npm i -g @ashlr/phantom';

describe('phm inbox: missing proposal store', () => {
  it('every verb reports a missing proposal store the same way, as JSON under --json', async () => {
    vi.resetModules();
    vi.doMock('../src/core/inbox/store.js', () => {
      throw new Error('Cannot find module inbox/store.js\n    at internal-loader.js:12:3');
    });
    const cmd = (await import('../src/cli/inbox.js')).cmdInbox;
    for (const args of [[], ['show', 'abc'], ['approve', 'abc', '--yes'], ['submit', 'abc', '--yes'], ['reject', 'abc'], ['automerge', 'abc']]) {
      const human = await run(args, cmd);
      expect(human.code).toBe(1);
      expect(human.errs).toContain('could not load its proposal store');
      expect(human.errs).toContain(REINSTALL);
      expect(human.errs).not.toMatch(INTERNALS);

      const machine = await run([...args, '--json'], cmd);
      expect(machine.code).toBe(1);
      expect(machine.errs).toBe('');
      expect(json(machine.out)).toMatchObject({ ok: false, next: expect.stringContaining(REINSTALL) });
    }
  });
});
