import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cmdGoals } from '../src/cli/goals.js';
import { runMirrorCli } from '../src/cli/mirror.js';
import { cmdWiki } from '../src/cli/wiki.js';
import { cmdBets } from '../src/cli/bets.js';

let text = '';
beforeEach(() => {
  text = '';
  const grab = (chunk: unknown): boolean => { text += String(chunk); return true; };
  vi.spyOn(process.stderr, 'write').mockImplementation(grab as never);
  vi.spyOn(process.stdout, 'write').mockImplementation(grab as never);
  vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => { text += `${a.join(' ')}\n`; });
  vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { text += `${a.join(' ')}\n`; });
});
afterEach(() => vi.restoreAllMocks());

describe('actionable errors: goals', () => {
  it.each<[string[], RegExp]>([
    [['add'], /phm goals add "/],
    [['show'], /phm goals show <goal-id>.*phm goals list/],
    [['plan'], /phm goals plan <goal-id>/],
    [['advance'], /phm goals advance <goal-id>/],
    [['delete'], /phm goals delete <goal-id>/],
    [['pause'], /phm goals pause <goal-id>.*phm goals list/],
    [['skip', 'g1'], /phm goals skip <goal-id> <milestone-id>/],
    [['reorder', 'g1'], /phm goals reorder <goal-id> <milestone-id>/],
  ])('%j names the exact command', async (args, re) => {
    expect(await cmdGoals(args)).toBe(2);
    expect(text).toMatch(re);
    expect(text).not.toMatch(/\n\s+at /);
  }, 60_000);
});

describe('actionable errors: mirror', () => {
  it.each<[string[], RegExp]>([
    [['path'], /phm mirror path owner\/name.*phm mirror list/],
    [['add'], /phm mirror add owner\/name/],
    [['rm'], /phm mirror remove owner\/name/],
    [['add', 'not-a-repo'], /not a GitHub owner\/name: not-a-repo.*phm mirror add ashlrai\/phantom/],
    [['rm', 'not-a-repo'], /not a GitHub owner\/name: not-a-repo/],
    [['sync'], /phm mirror sync --all/],
    [['sync', 'bad'], /not a GitHub owner\/name: bad.*phm mirror list/],
  ])('%j says what to run', async (args, re) => {
    expect(await runMirrorCli(args)).toBe(2);
    expect(text).toMatch(re);
  });
});

describe('actionable errors: wiki, bets', () => {
  it('wiki outside an enrolled repo says how to enroll or pick a repo', async () => {
    expect(await cmdWiki(['build', '--no-model'])).toBe(2);
    expect(text).toMatch(/not inside an enrolled repo/);
    expect(text).toMatch(/phm wiki build <repo>/);
    expect(text).toMatch(/phm enroll add <repo-path>/);
  });

  it('bets --from-prompt with a missing file says how to pass one', async () => {
    const err = vi.fn();
    const code = await cmdBets(['check', '--from-prompt', '/nonexistent/prompt.txt'], { err, out: vi.fn(), readers: { runsDir: '/nonexistent' } as never });
    expect(code).toBe(2);
    expect(err.mock.calls.join('\n')).toMatch(/--from-prompt \.\/prompt\.txt/);
  });
});
