import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { unknownChoiceMessage } from '../src/cli/errors.js';
import { cmdDaemon } from '../src/cli/daemon.js';
import { cmdDrafts } from '../src/cli/drafts.js';
import { cmdMcp } from '../src/cli/mcp.js';
import { cmdMemory } from '../src/cli/memory.js';
import { cmdPlan } from '../src/cli/plan.js';
import { cmdPrs } from '../src/cli/prs.js';
import { cmdWorktrees } from '../src/cli/worktrees.js';

const dirs: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

/** Run a CLI entry point and return its exit code plus everything it wrote to stderr. */
async function refusal(run: () => Promise<number>): Promise<{ code: number; text: string }> {
  const errs: string[] = [];
  vi.spyOn(console, 'error').mockImplementation((m?: unknown) => { errs.push(String(m)); });
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => { errs.push(String(chunk)); return true; });
  const code = await run();
  vi.restoreAllMocks();
  return { code, text: errs.join('\n') };
}

describe('unknownChoiceMessage', () => {
  it('names the token, a close match and the help command', () => {
    expect(unknownChoiceMessage('config subcommand', 'gt', ['get', 'set'], 'phm config --help'))
      .toBe('Unknown config subcommand: gt (did you mean get?). Run `phm config --help` to see what is supported.');
  });
  it('omits the suggestion when nothing is close', () => {
    expect(unknownChoiceMessage('thing', 'zzzzzz', ['get', 'set'], 'phm x --help')).not.toContain('did you mean');
  });
});

describe('subcommand refusals say what to run instead', () => {
  it('plan: missing file, unknown verb, two files and an unreadable path', async () => {
    const run = (argv: string[]) => { const errs: string[] = []; return cmdPlan(argv, { err: m => errs.push(m), out: () => {} }).then(code => ({ code, text: errs.join('\n') })); };
    expect(await run(['check'])).toMatchObject({ code: 2, text: expect.stringContaining('needs a plan file. Run `phm plan check <file>`') });
    expect((await run(['chek', 'x'])).text).toContain('Unknown plan subcommand: chek (did you mean check?)');
    expect((await run(['check', 'a', 'b'])).text).toContain('takes one plan file, got "a" and "b"');
    expect((await run(['check', '--min-bets', 'x', 'f'])).text).toContain('--min-bets needs a whole number');
    expect((await run(['dup'])).text).toContain('needs the bet text');
    const dir = await mkdtemp(join(tmpdir(), 'errmsg-plan-')); dirs.push(dir);
    const missing = await run(['check', join(dir, 'nope.md')]);
    expect(missing.code).toBe(1);
    expect(missing.text).toContain('no such file');
    expect(missing.text).toContain('rerun `phm plan check <file>`');
    expect((await run(['check', dir])).text).toContain('it is a folder, not a plan file');
  });

  it('memory: kind, text, id and verb mistakes carry the corrected command', async () => {
    const home = await mkdtemp(join(tmpdir(), 'errmsg-memory-')); dirs.push(home);
    vi.stubEnv('HOME', home); vi.stubEnv('USERPROFILE', home);
    const add = await refusal(() => cmdMemory(['add', 'prefer small PRs']));
    expect(add.code).toBe(2);
    expect(add.text).toContain('needs --kind (preference, doctrine, fact)');
    expect(add.text).toContain('phm memory add "prefer small PRs" --kind fact');
    expect((await refusal(() => cmdMemory(['add', 'x', '--kind', 'zz']))).text).toContain('Unknown kind "zz"');
    expect((await refusal(() => cmdMemory(['forget']))).text).toContain('List ids with phm memory list');
    expect((await refusal(() => cmdMemory(['forget', 'nope']))).text).toContain('No memory with id nope');
    expect((await refusal(() => cmdMemory(['lst']))).text).toContain('did you mean list?');
    expect((await refusal(() => cmdMemory(['list', '--bogus']))).text).toContain('Unknown option: --bogus');
    vi.unstubAllEnvs();
  });

  it('worktrees: a typo names the token; a mode without --reap says how to pair it', async () => {
    const run = async (args: string[]) => { const errs: string[] = []; const code = await cmdWorktrees(args, { output: { log: () => {}, error: m => errs.push(m) } }); return { code, text: errs.join('\n') }; };
    const typo = await run(['--reap', '--dry-ru']);
    expect(typo.code).toBe(2);
    expect(typo.text).toContain('Unknown argument: --dry-ru (did you mean --dry-run?)');
    expect((await run(['--apply'])).text).toContain('phm worktrees --reap --dry-run');
  });

  it('daemon, drafts, prs and mcp list refuse typos with a suggestion', async () => {
    expect((await refusal(() => cmdDaemon(['statu']))).text).toContain('Unknown daemon subcommand: statu (did you mean status?)');
    const dir = await mkdtemp(join(tmpdir(), 'errmsg-drafts-')); dirs.push(dir);
    expect((await refusal(() => cmdDrafts(['lst'], { runsDir: dir }))).text).toContain('Unknown drafts subcommand: lst (did you mean list?)');
    const approve = await refusal(() => cmdDrafts(['approve'], { runsDir: dir }));
    expect(approve).toMatchObject({ code: 2, text: expect.stringContaining('`phm drafts approve` needs a draft id. List ids with `phm drafts list`') });
    expect((await refusal(() => cmdPrs(['triag']))).text).toContain('did you mean triage?');
    const repo = await refusal(() => cmdPrs(['triage', '--repo', 'x', '--json']));
    expect(repo.code).toBe(2);
    expect(repo.text).toContain('--repo must look like ashlrai/<name>');
    expect((await refusal(() => cmdPrs(['triage', '--repo', 'ashlrai/phantom']))).text).toContain('add --json');
    const mcp = await refusal(() => cmdMcp(['list', '--jsn']));
    expect(mcp.code).toBe(2);
    expect(mcp.text).toContain('unknown option: --jsn (did you mean --json?)');
  });
});
