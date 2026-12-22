/**
 * Usage refusals name what was wrong. A mistyped flag, a missing value or an
 * unknown subcommand used to dump the usage block and exit 2 without saying
 * which token was the problem. `refuseUsage` now prints one `error:` line
 * (the token, the nearest accepted spelling, and the corrected command or the
 * `--help` to run) before the usage, and the most used read verbs go through it.
 * Unit only: every case refuses before the verb reads state or spawns anything.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { refuseUsage, usageRefusalReason } from '../src/cli/errors.js';
import { cmdApprovals, cmdDecisions } from '../src/cli/approvals.js';
import { cmdFleetSpend } from '../src/cli/fleet-spend.js';
import { cmdDocs, docsSurfaceRefusal } from '../src/cli/help.js';
import { cmdHost } from '../src/cli/host.js';
import { cmdIdeas } from '../src/cli/ideas.js';
import { cmdNeedsYou } from '../src/cli/needs-you.js';
import { cmdOrg } from '../src/cli/org.js';
import { cmdPools } from '../src/cli/pools.js';
import { cmdPrs } from '../src/cli/prs.js';
import { cmdSelf } from '../src/cli/self.js';
import { cmdTeam } from '../src/cli/team.js';

const USAGE = `Usage: phm demo [--json] [--since 6h] [--limit N] [--repo <owner/name>]
       phm demo show <id> [--json]
       phm demo plan [--apply]`;

afterEach(() => { vi.restoreAllMocks(); });

/** Run a verb with stderr captured; returns the exit code and each stderr line. */
async function refused(run: () => Promise<number> | number): Promise<{ code: number; err: string[]; out: string[] }> {
  const err: string[] = [], out: string[] = [];
  vi.spyOn(console, 'error').mockImplementation((line: unknown) => { err.push(String(line)); });
  vi.spyOn(console, 'log').mockImplementation((line: unknown) => { out.push(String(line)); });
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => { out.push(String(chunk)); return true; });
  const code = await run();
  return { code, err, out };
}

describe('usageRefusalReason', () => {
  it('names an unknown option, the nearest accepted one, and the corrected command', () => {
    expect(usageRefusalReason('demo', ['--jsno'], USAGE))
      .toBe('unknown option "--jsno" (did you mean --json?). Run `phm demo --json`.');
    expect(usageRefusalReason('demo', ['show', 'a1', '--lmit', '5'], USAGE))
      .toBe('unknown option "--lmit" (did you mean --limit?). Run `phm demo show a1 --limit 5`.');
  });

  it('points at --help when there is no near spelling or the argv is not safe to echo as a command', () => {
    expect(usageRefusalReason('demo', ['--frobnicate'], USAGE)).toBe('unknown option "--frobnicate". Run `phm demo --help` for the accepted forms.');
    expect(usageRefusalReason('demo', ['show', 'two words', '--jsn'], USAGE))
      .toBe('unknown option "--jsn" (did you mean --json?). Run `phm demo --help` for the accepted forms.');
  });

  it('says which value option is missing its value, with the form from the usage', () => {
    expect(usageRefusalReason('demo', ['--since'], USAGE)).toBe('option --since needs a value, as in `--since 6h`. Run `phm demo --help` for the accepted forms.');
    expect(usageRefusalReason('demo', ['--repo'], USAGE)).toContain('as in `--repo <owner/name>`');
    expect(usageRefusalReason('demo', ['--limit'], USAGE)).toContain('as in `--limit N`');
  });

  it('reports a repeated option', () => {
    expect(usageRefusalReason('demo', ['--json', '--json'], USAGE)).toBe('option --json was given more than once. Run `phm demo --help` for the accepted forms.');
  });

  it('suggests the nearest subcommand for a typo, in both usage spellings', () => {
    expect(usageRefusalReason('demo', ['shwo', 'a1'], USAGE)).toBe('unknown subcommand "shwo" (did you mean show?). Run `phm demo show a1`.');
    expect(usageRefusalReason('team', ['lsit'], 'Usage: phm team <list|add|show> [--json]'))
      .toBe('unknown subcommand "lsit" (did you mean list?). Run `phm team list`.');
    expect(usageRefusalReason('pools', ['bogus'], 'Usage: phm pools [--text]'))
      .toBe('unexpected argument "bogus". Run `phm pools --help` for the accepted forms.');
  });

  it('never calls a word the usage mentions unknown, so free ids and valid verbs are not misreported', () => {
    expect(usageRefusalReason('demo', ['plan', 'extra'], USAGE))
      .toBe('these arguments match none of the forms below: "plan" "extra". Run `phm demo --help` for the accepted forms.');
  });

  it('asks for a subcommand when none was given', () => {
    expect(usageRefusalReason('demo', [], USAGE)).toBe('`phm demo` needs a subcommand: one of show, plan. Run `phm demo --help` for the accepted forms.');
    expect(usageRefusalReason('self', [], 'Usage: phm self drift [--json]')).toBe('`phm self` needs a subcommand. Run `phm self drift`.');
    expect(usageRefusalReason('demo', [], 'Usage: phm demo --file <path>')).toBe('`phm demo` needs more arguments. Run `phm demo --help` for the accepted forms.');
  });

  it('treats tokens after -- and negative numbers as positionals', () => {
    expect(usageRefusalReason('demo', ['--', '--jsno'], USAGE)).not.toContain('unknown option');
    expect(usageRefusalReason('demo', ['show', '-5'], USAGE)).not.toContain('unknown option');
  });

  it('accepts --flag=value spellings of named options', () => {
    expect(usageRefusalReason('demo', ['--since=6h', '--jsno'], USAGE)).toBe('unknown option "--jsno" (did you mean --json?). Run `phm demo --since=6h --json`.');
  });

  it('truncates a very long token instead of echoing it whole', () => {
    const reason = usageRefusalReason('demo', [`--${'x'.repeat(200)}`], USAGE);
    expect(reason).toContain('..."');
    expect(reason.length).toBeLessThan(160);
  });
});

describe('refuseUsage', () => {
  it('prints the reason on an error: line, then the usage, and returns 2', async () => {
    const { code, err } = await refused(() => refuseUsage('demo', ['--jsno'], USAGE));
    expect(code).toBe(2);
    expect(err).toHaveLength(2);
    expect(err[0]).toMatch(/error: .*unknown option "--jsno"/);
    expect(err[1]).toBe(USAGE);
  });

  it('prefers the verb\'s own reason and writes through an injected writer', () => {
    const lines: string[] = [];
    expect(refuseUsage('demo', [], USAGE, { reason: 'say --auto', write: line => lines.push(line) })).toBe(2);
    expect(lines).toEqual(['error: say --auto', USAGE]);
  });

  it('scrubs a secret pasted in place of a flag', async () => {
    const key = `sk-ant-api03-${'x'.repeat(40)}`;
    const { err } = await refused(() => refuseUsage('demo', [`--${key}`], USAGE));
    expect(err.join('\n')).not.toContain(key);
  });
});

describe('verbs name what was wrong before printing their usage', () => {
  it('phm pools', async () => {
    const typo = await refused(() => cmdPools(['--txet']));
    expect(typo.code).toBe(2);
    expect(typo.err[0]).toContain('unknown option "--txet" (did you mean --text?). Run `phm pools --text`.');
    const interval = await refused(() => cmdPools(['--interval', '30']));
    expect(interval.err[0]).toContain('--interval only applies with --watch. Run `phm pools --watch --interval 30`.');
    const waste = await refused(() => cmdPools(['waste', '--jsn']));
    expect(waste.err[0]).toContain('Run `phm pools waste --json`.');
  });

  it('phm spend', async () => {
    const read = vi.fn(async () => { throw new Error('must not read'); });
    const { code, err } = await refused(() => cmdFleetSpend(['--jsno'], read));
    expect(code).toBe(2);
    expect(read).not.toHaveBeenCalled();
    expect(err[0]).toContain('unknown option "--jsno" (did you mean --json?). Run `phm spend --json`.');
  });

  it('phm self', async () => {
    const read = vi.fn();
    expect((await refused(() => cmdSelf([], read))).err[0]).toContain('`phm self` needs a subcommand. Run `phm self drift`.');
    expect((await refused(() => cmdSelf(['drfit', '--json'], read))).err[0]).toContain('(did you mean drift?). Run `phm self drift --json`.');
    expect((await refused(() => cmdSelf(['drift', '--repo'], read))).err[0]).toContain('option --repo needs a value');
    expect(read).not.toHaveBeenCalled();
  });

  it('phm ideas', async () => {
    expect((await refused(() => cmdIdeas(['list', '--txt']))).err[0]).toContain('Run `phm ideas list --text`.');
    const none = await refused(() => cmdIdeas(['queue']));
    expect(none.code).toBe(2);
    expect(none.err[0]).toContain('`phm ideas queue` needs one idea id. List the ids with `phm ideas list --text`');
    expect((await refused(() => cmdIdeas(['queue', 'a', 'b']))).err[0]).toContain('takes one idea id, got 2');
  });

  it('phm host', async () => {
    expect((await refused(() => cmdHost(['tpo']))).err[0]).toContain('unknown subcommand "tpo" (did you mean top?). Run `phm host top`.');
    expect((await refused(() => cmdHost(['top', '--floor', 'abc']))).err[0]).toContain('--floor takes a number of GB of free disk');
    expect((await refused(() => cmdHost(['memory', '--jsn']))).err[0]).toContain('Run `phm host memory --json`.');
    expect((await refused(() => cmdHost(['disk', '--json', '--json']))).err[0]).toContain('option --json was given more than once');
  });

  it('phm prs', async () => {
    expect((await refused(() => cmdPrs([]))).err[0]).toContain('`phm prs` needs a subcommand: one of arm-sweep, triage.');
    expect((await refused(() => cmdPrs(['triage']))).err[0]).toContain('`phm prs triage` prints JSON only. Run `phm prs triage --json`.');
    expect((await refused(() => cmdPrs(['triage', '--json', '--limit', '0']))).err[0]).toContain('--limit takes a whole number from 1 to 10000');
    expect((await refused(() => cmdPrs(['triage', '--json', '--repo', 'other/x']))).err[0]).toContain('--repo takes an ashlrai repository');
  });

  it('phm approvals and phm decisions', async () => {
    expect((await refused(() => cmdApprovals(['--team']))).err[0]).toContain('option --team needs a value, as in `--team <id>`');
    expect((await refused(() => cmdApprovals(['ask', '--question', 'ship it?']))).err[0])
      .toContain('`phm approvals ask` needs --options. Run `phm approvals ask --question "<text>" --options yes,no`.');
    expect((await refused(() => cmdApprovals(['ask', '--qestion', 'x']))).err[0]).toContain('did you mean --question?');
    expect((await refused(() => cmdApprovals(['answer']))).err[0]).toContain('List the open refs with `phm approvals`');
    expect((await refused(() => cmdDecisions(['answer']))).err[0]).toContain('List the codes with `phm decisions`');
    const word = await refused(() => cmdDecisions(['answer', '3f2a', 'maybe']));
    expect(word.code).toBe(2);
    expect(word.err[0]).toContain('"maybe" is not an answer: use yes, no or later, e.g. `phm decisions answer 3f2a yes`.');
  });

  it('phm needs-you writes through its injected error writer', async () => {
    const lines: string[] = [];
    expect(await cmdNeedsYou(['--frame', 'nope'], { error: line => lines.push(line), output: () => {} })).toBe(2);
    expect(lines[0]).toMatch(/^error: --frame takes one of claude, .*`phm needs-you --frame claude`/);
    lines.length = 0;
    expect(await cmdNeedsYou(['--jsn'], { error: line => lines.push(line), output: () => {} })).toBe(2);
    expect(lines[0]).toBe('error: unknown option "--jsn" (did you mean --json?). Run `phm needs-you --json`.');
  });

  it('phm team and phm org suggest the nearest verb', async () => {
    expect((await refused(() => cmdTeam(['lsit']))).err[0]).toContain('unknown subcommand "lsit" (did you mean list?). Run `phm team list`.');
    expect((await refused(() => cmdOrg(['shwo']))).err[0]).toContain('unknown subcommand "shwo" (did you mean show?). Run `phm org show`.');
    expect((await refused(() => cmdOrg(['--minutes', '0']))).err[0]).toContain('--minutes must be a whole number from 1 to 1440, e.g. `phm org --minutes 60`');
  });

  it('phm org --json keeps its parseable envelope', async () => {
    const { code, out } = await refused(() => cmdOrg(['shwo', '--json']));
    expect(code).toBe(2);
    expect(JSON.parse(out[0]!)).toMatchObject({ schema: 'org.error.v1', error: { code: 'usage', message: "Unknown org command 'shwo'. Run: phm org --help" } });
  });

  it('phm docs', async () => {
    expect(docsSurfaceRefusal([])).toBe('`phm docs` needs a surface. Run `phm docs --agent` for the agent cheat sheet, or `phm docs cli --check` to check the CLI reference.');
    expect(docsSurfaceRefusal(['agent'])).toContain('unknown surface "agent" (did you mean --agent?)');
    expect(docsSurfaceRefusal(['--bogus'])).toContain('unknown option "--bogus"');
    const { code, err } = await refused(() => cmdDocs(['agnet']));
    expect(code).toBe(2);
    expect(err[0]).toContain('unknown surface "agnet" (did you mean --agent?)');
  });
});
