import { mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cmdFleetEvalPrsExport } from '../src/cli/fleet-eval-prs-export.js';
import {
  EVAL_PRS_FIELDS, MAX_EXPORT_BYTES, evalPrsExportPath, exportEvalPrs,
  type EvalPrsGhRunner, type ExportEvalPrsOptions,
} from '../src/core/fleet/eval-prs-export.js';
import { parseGhPullRequests } from '../src/core/fleet/eval-report.js';

const publication = vi.hoisted(() => ({ abort: undefined as (() => void) | undefined }));
vi.mock('../src/core/util/private-file-write.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/util/private-file-write.js')>();
  return { ...actual, writePrivateFileAtomicallyAsync: (
    temp: string, target: string, bytes: string | Buffer, options: Parameters<typeof actual.writePrivateFileAtomicallyAsync>[3],
  ) => actual.writePrivateFileAtomicallyAsync(temp, target, bytes, {
    ...options, beforePublish() { publication.abort?.(); options.beforePublish(); },
  }) };
});

const REPO = 'fixture/one';
const OTHER = 'fixture/two';
const now = () => new Date('2026-12-01T12:00:00Z');
const row = (repo = REPO, number = 1, body = 'Synthetic PR body', mergedAt = now().toISOString()) => ({
  url: `https://github.com/${repo}/pull/${number}`, number, headRefOid: 'fake-head', title: 'Synthetic PR',
  state: 'MERGED', mergedAt, mergeCommit: { oid: 'fake-merge' }, body,
});
const fakeGh = (perRepo: Record<string, unknown[] | string | null>): EvalPrsGhRunner => async args => {
  if (args[0] === '--version') return 'gh version 2.99.0';
  const value = perRepo[args[args.indexOf('--repo') + 1]!] ?? null;
  return Array.isArray(value) ? JSON.stringify(value) : value;
};

let scratch: string;
let runsDir: string;
let target: string;
let options: ExportEvalPrsOptions;
beforeEach(async () => {
  scratch = await mkdtemp(join(tmpdir(), 'eval-prs-export-'));
  runsDir = join(scratch, 'runs');
  target = evalPrsExportPath(runsDir);
  options = { runsDir, repos: [REPO], now, gh: fakeGh({ [REPO]: [row()] }) };
});
afterEach(async () => {
  publication.abort = undefined;
  vi.restoreAllMocks();
  await rm(scratch, { recursive: true, force: true });
});

async function seedPrior() {
  const gh = fakeGh({ [REPO]: [row(REPO, 41)] });
  expect(await exportEvalPrs({ ...options, gh, apply: true })).toMatchObject({ state: 'written', path: target });
  const before = await readFile(target);
  const { ino, mtimeMs } = await stat(target);
  return async () => {
    expect(await readFile(target)).toEqual(before);
    expect(await stat(target)).toMatchObject({ ino, mtimeMs });
    expect(await readdir(join(runsDir, 'metrics'))).toEqual(['eval-prs.json']);
  };
}

it('prints the default preview and atomically replaces a prior file with explicit apply', async () => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const args = ['--repo', REPO, '--runs-dir', runsDir, '--json'];
  const gh = vi.fn(fakeGh({ [REPO]: [row(), row(REPO, 2, 'newer', '2026-12-01T13:00:00Z')] }));
  expect(await cmdFleetEvalPrsExport([...args, '--days', '7', '--limit', '50'], { gh, now })).toBe(0);
  expect(JSON.parse(log.mock.calls[0]![0])).toMatchObject({
    state: 'dry-run', apply: false, rows: 2, fetchedRows: 2, path: null,
    repos: [{ repo: REPO, state: 'ok', rows: 2 }],
  });
  expect(gh.mock.calls[1]?.[0]).toEqual(['pr', 'list', '--repo', REPO, '--state', 'merged',
    '--search', 'merged:>=2026-11-24', '--limit', '50', '--json', EVAL_PRS_FIELDS]);
  expect(EVAL_PRS_FIELDS.split(',')).toEqual(['url', 'number', 'title', 'state', 'mergedAt', 'mergeCommit', 'body', 'headRefOid', 'author']);
  await expect(stat(runsDir)).rejects.toMatchObject({ code: 'ENOENT' });

  await seedPrior();
  expect(await cmdFleetEvalPrsExport([...args, '--apply'], { gh, now })).toBe(0);
  const text = await readFile(target, 'utf8');
  expect(JSON.parse(text)).toEqual([row(REPO, 2, 'newer', '2026-12-01T13:00:00Z'), row()]);
  expect(parseGhPullRequests(text)).toMatchObject({ rows: [{ number: 2 }, { number: 1 }], ignored: 0 });
  expect(JSON.parse(log.mock.calls[1]![0])).toMatchObject({ state: 'written', path: target, bytes: Buffer.byteLength(text) });
});

it.each([null, 'not json', '[null]', '[{}]', JSON.stringify([row(REPO)])])(
  'preserves the prior artifact when a repo read returns %s', async failure => {
    const gh = fakeGh({ [REPO]: [row()], [OTHER]: failure });
    const args = ['--runs-dir', runsDir, '--repo', REPO, '--repo', OTHER, '--apply', '--json'];
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const run = async () => {
      expect(await cmdFleetEvalPrsExport(args, { gh, now })).toBe(1);
      expect(JSON.parse(log.mock.calls.at(-1)![0])).toMatchObject({
        state: 'degraded', detail: 'one or more repo reads failed', path: null, rows: 1,
        repos: [{ state: 'ok' }, { state: 'failed' }],
      });
    };
    await run();
    await expect(stat(target)).rejects.toMatchObject({ code: 'ENOENT' });
    const unchanged = await seedPrior();
    await run();
    await unchanged();
  },
);

it('reports unavailable gh, all failed reads, and invalid scope without creating a file', async () => {
  expect(await exportEvalPrs({ ...options, apply: true, gh: async () => null })).toMatchObject({ state: 'missing', path: null });
  expect(await exportEvalPrs({ ...options, apply: true, gh: fakeGh({}) })).toMatchObject({
    state: 'error', detail: 'every repo read failed', fetchedRows: 0, repos: [{ state: 'failed' }],
  });
  expect(await exportEvalPrs({ ...options, repos: ['bad name!'] })).toMatchObject({ state: 'error', detail: 'no valid owner/name repos' });
  await expect(stat(runsDir)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('uses discovery for omitted repos and preserves the prior file if discovery fails or is incomplete', async () => {
  const discovery = { repoCwds: new Map([[REPO, scratch], [REPO.toUpperCase(), scratch], ['', scratch]]),
    jobRepo: new Map<string, string>(), jobs: [], degraded: false };
  const inputs = { ...options, repos: undefined, gh: fakeGh({ [REPO]: [row()], [REPO.toUpperCase()]: [row()] }) };
  expect(await exportEvalPrs({ ...inputs, discoverRepos: async () => discovery })).toMatchObject({ state: 'dry-run', rows: 2 });
  const unchanged = await seedPrior();
  const apply = { ...options, apply: true, repos: undefined };
  const incomplete = { ...discovery, repoCwds: new Map([[REPO, scratch]]), jobs: ['fake-job'] };
  expect(await exportEvalPrs({ ...apply, discoverRepos: async () => incomplete })).toMatchObject({
    state: 'degraded', detail: 'repo discovery incomplete', path: null,
  });
  expect(await exportEvalPrs({ ...apply, discoverRepos: async () => { throw new Error('synthetic error'); } })).toMatchObject({
    state: 'error', detail: 'repo discovery failed', path: null,
  });
  await unchanged();
});

it('reports cancellation, stops further reads, and preserves the prior artifact at the rename boundary', async () => {
  const unchanged = await seedPrior();
  const cancelled = { state: 'error', detail: 'export cancelled', path: null };
  const seen = vi.fn(options.gh!);
  expect(await exportEvalPrs({ ...options, gh: seen, apply: true, signal: AbortSignal.abort() })).toMatchObject(cancelled);
  expect(seen).not.toHaveBeenCalled();

  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const gh = vi.fn<EvalPrsGhRunner>(async (args, signal) => {
    if (args[0] === '--version') return 'gh version 2.99.0';
    process.emit('SIGINT', 'SIGINT');
    expect(signal?.aborted).toBe(true);
    return JSON.stringify([row()]);
  });
  const args = ['--runs-dir', runsDir, '--repo', REPO, '--repo', OTHER, '--apply', '--json'];
  expect(await cmdFleetEvalPrsExport(args, { gh, now })).toBe(1);
  expect(gh).toHaveBeenCalledTimes(2);
  expect(JSON.parse(log.mock.calls[0]![0])).toMatchObject(cancelled);

  publication.abort = () => { process.emit('SIGTERM', 'SIGTERM'); };
  expect(await cmdFleetEvalPrsExport(args, { gh: fakeGh({ [REPO]: [], [OTHER]: [] }), now })).toBe(1);
  expect(JSON.parse(log.mock.calls[1]![0])).toMatchObject(cancelled);
  await unchanged();
});

it.each(['row', 'byte'])('publishes nothing when the %s cap is reached', async cap => {
  const big = '界'.repeat(3400);
  const makeRows = (repo: string) => Array.from({ length: 700 }, (_, i) => row(repo, i + 1, big));
  const input = cap === 'row' ? { ...options, limit: 1 } :
    { ...options, repos: [REPO, OTHER], gh: fakeGh({ [REPO]: makeRows(REPO), [OTHER]: makeRows(OTHER) }) };
  const check = async () => {
    const result = await exportEvalPrs({ ...input, apply: true });
    expect(result).toMatchObject({ state: 'degraded', path: null, fetchedRows: cap === 'row' ? 1 : 1400 });
    expect(result.detail).toContain(`${cap} limit`);
    expect(result.rows + result.droppedRows).toBe(result.fetchedRows);
    expect(result.bytes).toBeLessThan(MAX_EXPORT_BYTES);
    if (cap === 'byte') expect(result.droppedRows).toBeGreaterThan(0);
  };
  await check();
  await expect(stat(target)).rejects.toMatchObject({ code: 'ENOENT' });
  const unchanged = await seedPrior();
  await check();
  await unchanged();
});
