/**
 * A mistyped subcommand or a missing argument used to answer with a bare
 * usage dump (or "invalid arguments") that never named the token. These
 * refusals now say what was wrong and the exact command to run instead,
 * keep exit 2, and print no stack trace. In-process only: no CLI spawn, no
 * real home directory, no network.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cmdChannels } from '../src/cli/channels.js';
import { subcommandsOf } from '../src/cli/completions.js';
import { cmdDesktopOperator, parseDesktopOperatorArgs } from '../src/cli/desktop-operator.js';
import { didYouMeanSubcommand, shownToken, unknownSubcommandMessage } from '../src/cli/errors.js';
import { cmdFailures } from '../src/cli/failures.js';
import { cmdFleet } from '../src/cli/fleet.js';
import { cmdFleetSupply } from '../src/cli/fleet-supply.js';
import { cmdModels } from '../src/cli/models.js';
import { cmdNode } from '../src/cli/node.js';
import { cmdQueue } from '../src/cli/queue.js';
import { cmdRelease } from '../src/cli/release.js';
import { cmdResources } from '../src/cli/resources.js';
import { cmdRole } from '../src/cli/role.js';
import { cmdSkills } from '../src/cli/skills.js';
import { cmdSubagent } from '../src/cli/subagent.js';
import { runAgentsCli } from '../src/cli/agents-bus-contract.js';

const dirs: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

/** Run an entry point and collect stdout and stderr, whichever API it writes through. */
async function capture(run: () => Promise<number> | number): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((m?: unknown) => { out.push(String(m ?? '')); });
  vi.spyOn(console, 'error').mockImplementation((m?: unknown) => { err.push(String(m ?? '')); });
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => { out.push(String(chunk)); return true; });
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => { err.push(String(chunk)); return true; });
  const code = await run();
  vi.restoreAllMocks();
  return { code, out: out.join('\n'), err: err.join('\n') };
}

const noStack = (text: string) => expect(text).not.toMatch(/^\s+at /m);

describe('unknownSubcommandMessage', () => {
  it('names the token, the corrected command and the help command', () => {
    expect(unknownSubcommandMessage('skills', 'lst'))
      .toBe('Unknown skills subcommand: lst. Did you mean `phm skills list`? Run `phm skills --help` to see every subcommand.');
  });

  it('drops the suggestion when nothing is close and never suggests a flag', () => {
    expect(unknownSubcommandMessage('skills', 'zzzzzz')).toBe('Unknown skills subcommand: zzzzzz. Run `phm skills --help` to see every subcommand.');
    expect(didYouMeanSubcommand('x', '-json', ['--json'])).toBe('');
  });

  it('reads its default choices from the completion list', () => {
    expect(subcommandsOf('skills')).toContain('audit');
    expect(subcommandsOf('no-such-verb')).toEqual([]);
    expect(didYouMeanSubcommand('release', 'stats')).toBe(' Did you mean `phm release status`?');
  });

  it('echoes a bounded token with control characters replaced', () => {
    expect(shownToken('a\u001b[2Jb\u0085')).toBe('a?[2Jb?');
    expect(shownToken('x'.repeat(200))).toHaveLength(80);
    expect(unknownSubcommandMessage('queue', '\u001b]0;pwn\u0007')).not.toMatch(/\p{Cc}/u);
  });
});

describe('typos name the subcommand that was meant', () => {
  it.each([
    ['skills', () => cmdSkills(['lst']), 'Did you mean `phm skills list`?'],
    ['queue', () => cmdQueue(['lst']), 'Did you mean `phm queue list`?'],
    ['models', () => cmdModels(['lst']), 'Did you mean `phm models list`?'],
    ['node', () => cmdNode(['joni']), 'Did you mean `phm node join`?'],
    ['node contributor', () => cmdNode(['contributor', 'stat']), 'Did you mean `phm node contributor status`?'],
    ['fleet', () => cmdFleet(['lanez']), 'Did you mean `phm fleet lanes`?'],
    ['subagent', () => cmdSubagent(['spwn']), 'Did you mean `phm subagent spawn`?'],
    ['release', () => cmdRelease(['stats']), 'Did you mean `phm release status`?'],
    ['role', () => cmdRole(['stauts']), 'Did you mean `phm role status`?'],
    ['channels', () => cmdChannels(['stauts']), 'Did you mean `phm channels status`?'],
    ['agents', () => runAgentsCli(['lst']), 'Did you mean `phm agents list`?'],
    ['resources', () => cmdResources(['stal']), 'Did you mean `phm resources stale`?'],
  ] as const)('%s', async (_name, run, suggestion) => {
    const r = await capture(run);
    expect(r.code).toBe(2);
    expect(r.err).toContain(suggestion);
    noStack(r.err);
  });

  it('failures refuses a typo before looking for the library, even outside a checkout', async () => {
    const root = await mkdtemp(join(tmpdir(), 'errmsg-failures-')); dirs.push(root);
    const r = await capture(() => cmdFailures(['scna'], { root }));
    expect(r.code).toBe(2);
    expect(r.err).toContain('Did you mean `phm failures scan`?');
    expect(r.err).not.toContain('not found');
  });

  it('desktop suggests the installer and skips the operator-only usage', async () => {
    expect(parseDesktopOperatorArgs(['instal'])).toEqual({
      error: 'Unknown desktop subcommand: instal. Did you mean `phm desktop install`? Run `phm desktop --help` to see every subcommand.',
      brief: true,
    });
    const errors: string[] = [];
    expect(await cmdDesktopOperator(['instal'], { error: line => errors.push(line) })).toBe(2);
    expect(errors).toHaveLength(1);
  });
});

describe('missing or wrong arguments say how to fix them', () => {
  it('skills: missing pack path, missing id, bad status; --json carries the reason', async () => {
    expect((await capture(() => cmdSkills(['audit']))).err).toContain('Run `phm skills audit <pack-path>`');
    expect((await capture(() => cmdSkills(['revoke']))).err).toContain('List ids with `phm skills list`');
    expect((await capture(() => cmdSkills(['list', '--status', 'live']))).err).toContain('Use candidate, verified, deprecated or revoked');
    const json = await capture(() => cmdSkills(['audit', '--json']));
    expect(json.code).toBe(2);
    expect(JSON.parse(json.out)).toMatchObject({ error: { code: 'invalid-usage', message: expect.stringContaining('needs the path of a skills pack') } });
    // A help request is not a mistake: usage alone, no error line.
    const help = await capture(() => cmdSkills(['--help']));
    expect(help.code).toBe(2);
    expect(help.err).toBe('');
  });

  it('queue: the --json envelope carries the reason; a stray flag is named', async () => {
    const json = await capture(() => cmdQueue(['lst', '--json']));
    expect(json.code).toBe(2);
    expect(JSON.parse(json.out)).toMatchObject({ command: 'queue', error: { code: 'usage', message: expect.stringContaining('`phm queue list`') } });
    expect((await capture(() => cmdQueue(['--bogus']))).err).toContain('Unknown option for `phm queue`: --bogus');
  });

  it('fleet supply names the bad token and a near flag', async () => {
    const r = await capture(() => cmdFleetSupply(['--lanes'], async () => ''));
    expect(r.code).toBe(2);
    expect(r.err).toContain('invalid fleet supply arguments: unknown option --lanes (did you mean --lane?)');
    expect((await capture(() => cmdFleetSupply(['extra'], async () => ''))).err).toContain('unexpected argument "extra"');
  });

  it('desktop: a missing --app names list-apps; a flag typo names the flag', () => {
    expect(parseDesktopOperatorArgs(['read'])).toEqual({ error: expect.stringContaining('List running apps with `phm desktop list-apps`') });
    expect(parseDesktopOperatorArgs(['read', '--ap', 'Notes'])).toEqual({ error: expect.stringContaining('unknown flag --ap (did you mean --app?)') });
    expect(parseDesktopOperatorArgs(['read', 'Notes'])).toEqual({ error: expect.stringContaining('e.g. --app "Notes"') });
  });

  it('subagent names each missing or invalid spawn field', async () => {
    const run = async (args: string[]) => (await capture(() => cmdSubagent(args, { options: {} }))).err;
    expect(await run(['spawn', '--tier', 'fast', '--task', 'x'])).toContain('needs --parent <id>');
    expect(await run(['spawn', '--parent', 'p1', '--tier', 'huge', '--task', 'x'])).toContain('--tier must be fast, mid, work or frontier');
    expect(await run(['spawn', '--parent', 'p1', '--tier', 'fast'])).toContain('--task needs the task text');
    expect(await run(['spawn', '--parent', 'p1', '--tsk', 'x'])).toContain('(did you mean --task?)');
    expect(await run(['result'])).toContain('`phm subagent result` needs one subagent id');
  });

  it('role, release and resources explain a bare or stray argument', async () => {
    expect((await capture(() => cmdRole(['status', 'extra']))).err).toContain('`phm role status` takes no arguments');
    expect((await capture(() => cmdRelease([]))).err).toContain('Start with `phm release status --text`');
    expect((await capture(() => cmdResources(['--jsn']))).err).toContain('unknown option --jsn (did you mean --json?)');
  });
});
