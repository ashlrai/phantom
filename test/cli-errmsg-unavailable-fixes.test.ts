/**
 * Bare "X unavailable" / "could not be read" refusals used to stop at the
 * symptom. Each one now says what happened, why, and the command to run next.
 * In-process only: no CLI spawn, no real home directory, no network, no secrets.
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cmdGrowth } from '../src/cli/growth.js';
import { cmdLeaderBrief } from '../src/cli/leader-brief.js';
import { cmdLibrary } from '../src/cli/library.js';
import { cmdObserve } from '../src/cli/observe.js';
import { cmdPrs } from '../src/cli/prs.js';
import { PULL_EXPORT_UNREADABLE } from '../src/core/observe/pulls.js';

const dirs: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

async function scratch(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'phm-errmsg-'));
  dirs.push(dir);
  return dir;
}

async function run(fn: () => Promise<number>): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((m?: unknown) => { out.push(String(m ?? '')); });
  vi.spyOn(console, 'error').mockImplementation((m?: unknown) => { err.push(String(m ?? '')); });
  const code = await fn();
  return { code, out: out.join('\n'), err: err.join('\n') };
}

/** what happened + why + exact command, and never a stack frame. */
function expectActionable(text: string, command: RegExp): void {
  expect(text).toMatch(/Fix:/);
  expect(text).toMatch(command);
  expect(text).not.toMatch(/\n\s+at /);
}

describe('unreadable --prs export', () => {
  it('growth names the expected shape and the flag to retry', async () => {
    const missing = join(await scratch(), 'none.json');
    const { code, err } = await run(() => cmdGrowth(['--prs', missing]));
    expect(code).toBe(1);
    expect(err).toBe(PULL_EXPORT_UNREADABLE);
    expectActionable(err, /--prs \/absolute\/path\/pulls\.json/);
    expect(err).toContain('repo, number, state and createdAt');
  });

  it('observe prints the same text, and the --json error carries it too', async () => {
    const missing = join(await scratch(), 'none.json');
    const human = await run(() => cmdObserve(['--prs', missing]));
    expect(human.code).toBe(1);
    expect(human.err).toBe(PULL_EXPORT_UNREADABLE);
    const json = await run(() => cmdObserve(['--json', '--prs', missing]));
    expect(json.code).toBe(1);
    expect(JSON.parse(json.out)).toMatchObject({ ok: false, error: PULL_EXPORT_UNREADABLE });
  });
});

describe('phm library', () => {
  it('list and show failures point at phm doctor', async () => {
    const boom = async (): Promise<never> => { throw new Error('/private/path/leak'); };
    const list = await run(() => cmdLibrary([], { read: boom }));
    expect(list.code).toBe(1);
    expectActionable(list.err, /`phm doctor`/);
    expect(list.err).not.toContain('/private/path/leak');
    const show = await run(() => cmdLibrary(['show', 'memory:0123456789abcdef'], { readItem: boom }));
    expect(show.code).toBe(1);
    expectActionable(show.err, /`phm doctor`/);
  });
});

describe('phm prs triage without a working gh', () => {
  it('says gh failed and gives the auth check', async () => {
    vi.stubEnv('PATH', await scratch());
    const { code, err } = await run(() => cmdPrs(['triage', '--json', '--limit', '1']));
    expect(code).toBe(1);
    expectActionable(err, /`gh auth status`/);
  });
});

describe('phm leader brief', () => {
  it('names the unwritable --write path case and the help command', async () => {
    const dir = await scratch();
    vi.stubEnv('ASHLR_RUNS_DIR', dir);
    await writeFile(join(dir, 'plain-file'), 'x');
    const { code, err } = await run(() => cmdLeaderBrief(['--write', join(dir, 'plain-file', 'brief.txt')]));
    expect(code).toBe(1);
    expectActionable(err, /`phm leader --help`/);
  });
});
