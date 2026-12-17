/**
 * `phm inbox` refusals say what happened, why, and the exact command that
 * fixes it, in one shape: `error: <what>` then a next-step line on stderr,
 * or `{ ok: false, error, next }` on stdout under --json. No internal file
 * names, milestone numbers or stack frames reach the user.
 *
 * Hermetic: a temp HOME holds the proposal store, the config module is
 * mocked, and the missing-module cases mock the lazy import to throw.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const { loadConfigSpy } = vi.hoisted(() => ({ loadConfigSpy: vi.fn() }));

vi.mock('../src/core/config.js', () => ({ loadConfig: () => loadConfigSpy() }));

import { cmdInbox } from '../src/cli/inbox.js';
import { createProposal, loadProposal, setStatus } from '../src/core/inbox/store.js';

const origHome = process.env.HOME;
let tmpHome: string;

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ashlr-inbox-errors-home-'));
  process.env.HOME = tmpHome;
  loadConfigSpy.mockReset();
});

afterEach(() => {
  fs.rmSync(tmpHome, { recursive: true, force: true });
  process.env.HOME = origHome;
  vi.restoreAllMocks();
  vi.doUnmock('../src/core/inbox/store.js');
  vi.doUnmock('../src/core/inbox/apply.js');
  vi.doUnmock('../src/core/inbox/merge.js');
  vi.resetModules();
});

type Cmd = (args: string[]) => Promise<number>;
interface Refusal { ok: boolean; error: string; next?: string; status?: string }

async function run(args: string[], cmd: Cmd = cmdInbox) {
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  const code = await cmd(args);
  const out = log.mock.calls.map(c => String(c[0])).join('\n');
  const errs = err.mock.calls.map(c => String(c[0])).join('\n');
  const errCalls = err.mock.calls.length;
  log.mockRestore();
  err.mockRestore();
  write.mockRestore();
  return { code, out, errs, errCalls };
}

const json = (out: string): Refusal => JSON.parse(out) as Refusal;

function makeProposal(title = 'Fixture proposal') {
  return createProposal({ repo: null, origin: 'agent', kind: 'note', title, summary: 'Fixture summary.' });
}

/** A fresh copy of the CLI whose lazy import of `module` fails, as on a broken install. */
async function cmdWithMissing(module: 'store' | 'apply' | 'merge'): Promise<Cmd> {
  vi.resetModules();
  // doMock registrations outlive resetModules; drop earlier ones so only the named module is missing.
  for (const other of ['store', 'apply', 'merge'] as const) vi.doUnmock(`../src/core/inbox/${other}.js`);
  vi.doMock(`../src/core/inbox/${module}.js`, () => {
    throw new Error(`Cannot find module inbox/${module}.js\n    at internal-loader.js:12:3`);
  });
  return (await import('../src/cli/inbox.js')).cmdInbox;
}

const INTERNALS = /M23|M47|not yet built|src\/core|\.ts\b|\n\s+at /;
const REINSTALL = 'npm i -g @ashlr/phantom';

describe('phm inbox: confirmation in a non-interactive shell', () => {
  it.each(['approve', 'submit'] as const)('%s without --yes names the exact re-run command', async (verb) => {
    const p = makeProposal();
    const human = await run([verb, p.id]);
    expect(human.code).toBe(2);
    expect(human.errs).toContain('this shell is not interactive');
    expect(human.errs).toContain(`\`phm inbox ${verb} ${p.id} --yes\``);
    expect(human.errs).not.toContain('non-TTY');

    const machine = await run([verb, p.id, '--json']);
    expect(machine.code).toBe(2);
    expect(machine.errs).toBe('');
    expect(json(machine.out)).toMatchObject({ ok: false, next: expect.stringContaining(`phm inbox ${verb} ${p.id} --yes`) });
    expect(loadProposal(p.id)?.status).toBe('pending');
  });
});

describe('phm inbox: ids', () => {
  it('reports an ambiguous prefix once and lists the ids it matched', async () => {
    const a = makeProposal('First');
    const b = makeProposal('Second');
    let shared = 0;
    while (shared < a.id.length && a.id[shared] === b.id[shared]) shared++;
    const prefix = a.id.slice(0, shared);
    expect(prefix.length).toBeGreaterThan(0);

    const human = await run(['show', prefix]);
    expect(human.code).toBe(1);
    expect(human.errCalls).toBe(1);
    expect(human.errs).toContain(`Id prefix "${prefix}" matches 2 proposals`);
    expect(human.errs).toContain(a.id);
    expect(human.errs).toContain(b.id);
    expect(human.errs).not.toContain('Proposal not found');

    const machine = await run(['reject', prefix, '--json']);
    expect(machine.errs).toBe('');
    expect(json(machine.out).next).toContain(b.id);
    expect(loadProposal(a.id)?.status).toBe('pending');
  });

  it('keeps the not-found refusal for an id that matches nothing', async () => {
    const { code, errs } = await run(['show', 'zz-no-such-proposal']);
    expect(code).toBe(1);
    expect(errs).toContain('Proposal not found: zz-no-such-proposal');
    expect(errs).toContain('`phm inbox --status all`');
  });
});

describe('phm inbox: a proposal in another state', () => {
  it('approve, reject and submit each point at the proposal and the pending list', async () => {
    const p = makeProposal();
    setStatus(p.id, 'rejected');
    const show = `\`phm inbox show ${p.id.slice(0, 12)}\``;

    for (const args of [['approve', p.id, '--yes'], ['reject', p.id], ['submit', p.id, '--yes']]) {
      const human = await run(args);
      expect(human.code).toBe(1);
      expect(human.errs).toContain('rejected');
      expect(human.errs).toContain(show);
      const machine = json((await run([...args, '--json'])).out);
      expect(machine).toMatchObject({ ok: false, status: 'rejected', next: expect.stringContaining('`phm inbox`') });
    }
    expect(loadProposal(p.id)?.status).toBe('rejected');
  });
});

describe('phm inbox: flags', () => {
  it.each([
    [['--bogus'], 'Unknown flag: --bogus', '`phm inbox --help`'],
    [['--status', 'nope'], '--status requires one of', '`phm inbox --status all`'],
    [['--since', 'yesterday-ish'], '--since requires an ISO timestamp', '`phm inbox --since 2026-01-31`'],
    [['--limit', '0'], '--limit requires a positive integer', '`phm inbox --limit 20`'],
    [['--frame'], '--frame requires one of', '`phm inbox --frame claude`'],
    [['--frame', 'nope'], '--frame requires one of: claude', 'got: nope'],
    [['approve', 'abc', '--frame', 'claude'], 'not `phm inbox approve`', '`phm inbox show abc --frame claude`'],
  ])('%j is a usage error with a command to run next', async (args, what, next) => {
    const { code, errs, out, errCalls } = await run(args);
    expect(code).toBe(2);
    expect(out).toBe('');
    expect(errCalls).toBe(1);
    expect(errs).toContain(what);
    expect(errs).toContain(next);
  });
});

describe('phm inbox: unreadable configuration', () => {
  it('names the cause and the config file without a stack frame', async () => {
    const p = makeProposal();
    loadConfigSpy.mockImplementation(() => {
      throw new Error('Unexpected token } in config.json\n    at parseConfig (config.js:10:5)');
    });
    const human = await run(['automerge', p.id]);
    expect(human.code).toBe(1);
    expect(human.errs).toContain('Could not load Phantom configuration (Unexpected token } in config.json)');
    expect(human.errs).toContain('~/.ashlr/config.json');
    expect(human.errs).toContain('`phm config list`');
    expect(human.errs).not.toMatch(/\n\s+at /);

    const machine = json((await run(['automerge', p.id, '--json'])).out);
    expect(machine.next).toContain('`phm config list`');
    expect(machine.error).not.toContain('parseConfig');
  });
});

describe('phm inbox: incomplete install', () => {
  it('every verb reports a missing proposal store the same way, as JSON under --json', async () => {
    const cmd = await cmdWithMissing('store');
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

  it('a missing apply step applies nothing and leaves the proposal pending', async () => {
    const p = makeProposal();
    const cmd = await cmdWithMissing('apply');
    const { code, errs } = await run(['approve', p.id, '--yes'], cmd);
    expect(code).toBe(1);
    expect(errs).toContain('nothing was applied and the proposal is pending again');
    expect(errs).toContain(REINSTALL);
    expect(errs).not.toMatch(INTERNALS);
    expect(loadProposal(p.id)?.status).toBe('pending');
  });

  it('a missing merge module refuses submit and automerge without acting', async () => {
    const p = makeProposal();
    const cmd = await cmdWithMissing('merge');
    const submit = await run(['submit', p.id, '--yes'], cmd);
    expect(submit.code).toBe(1);
    expect(submit.errs).toContain('nothing was submitted');
    const automerge = await run(['automerge', p.id], cmd);
    expect(automerge.code).toBe(1);
    expect(automerge.errs).toContain('nothing was merged');
    for (const r of [submit, automerge]) {
      expect(r.errs).toContain(REINSTALL);
      expect(r.errs).not.toMatch(INTERNALS);
    }
    expect(loadConfigSpy).not.toHaveBeenCalled();
    expect(loadProposal(p.id)?.status).toBe('pending');
  });
});
