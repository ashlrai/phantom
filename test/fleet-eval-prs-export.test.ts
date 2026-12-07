/**
 * eval-prs-export — the producer for <runs>/metrics/eval-prs.json.
 *
 * Contract:
 *   - One bounded `gh pr list --state merged --search merged:>=<since>`
 *     read per repo, light field set only; rows pass through verbatim —
 *     the file is exactly the gh-shaped array eval-report parses.
 *   - Dry run by default: apply:false reports and writes nothing; only
 *     apply:true publishes via the atomic private-file writer.
 *   - gh absent → state 'missing'; a repo whose read fails contributes
 *     no rows and reports 'failed' — never zero-filled evidence. All
 *     repos failing → 'error'; some failing → 'degraded'. Neither writes.
 *   - Repos come from explicit `repos` (validated owner/name) or
 *     discoverRepos/discoverFleetRepos when omitted.
 *   - MAX_EXPORT_BYTES keeps the file under eval-report's 16 MiB --prs
 *     cap by dropping the OLDEST rows first; droppedRows counts them.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  EVAL_PRS_EXPORT_RELATIVE,
  EVAL_PRS_FIELDS,
  MAX_EXPORT_BYTES,
  exportEvalPrs,
  evalPrsExportPath,
  type EvalPrsGhRunner,
} from '../src/core/fleet/eval-prs-export.js';
import { parseGhPullRequests } from '../src/core/fleet/eval-report.js';
import { cmdFleetEvalPrsExport } from '../src/cli/fleet-eval-prs-export.js';

const publication = vi.hoisted(() => ({ abortAtFence: undefined as (() => void) | undefined }));
vi.mock('../src/core/util/private-file-write.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/util/private-file-write.js')>();
  return {
    ...actual,
    writePrivateFileAtomicallyAsync: (...args: Parameters<typeof actual.writePrivateFileAtomicallyAsync>) => {
      const beforePublish = args[3].beforePublish;
      return actual.writePrivateFileAtomicallyAsync(args[0], args[1], args[2], {
        ...args[3],
        beforePublish: () => {
          publication.abortAtFence?.();
          beforePublish();
        },
      });
    },
  };
});

let scratch: string;
const NOW = new Date('2026-12-01T12:00:00Z');
const REPO = 'ashlrai/phantom';

beforeEach(async () => {
  scratch = await mkdtemp(join(tmpdir(), 'eval-prs-export-'));
});
afterEach(async () => {
  publication.abortAtFence = undefined;
  await rm(scratch, { recursive: true, force: true });
});

const PR_ROW = {
  url: 'https://github.com/ashlrai/phantom/pull/11817',
  number: 11817,
  title: 'feat(rsi): example',
  state: 'MERGED',
  mergedAt: '2026-12-01T13:24:12Z',
  mergeCommit: { oid: '9908b5fdadb3e9ff708dae6fd8551b6e22f0b8ac' },
  body: 'body text',
  headRefOid: 'abc123',
};

function fakeGh(perRepo: Record<string, unknown[] | string | null>): EvalPrsGhRunner {
  return async (args) => {
    const key = args.join(' ');
    if (key === '--version') return 'gh version 2.99.0';
    if (key.startsWith('pr list')) {
      const repo = args[args.indexOf('--repo') + 1]!;
      const value = perRepo[repo];
      if (value === undefined) return null;
      return typeof value === 'string' ? value : JSON.stringify(value);
    }
    return null;
  };
}

const runsDir = () => join(scratch, 'runs');

describe('exportEvalPrs', () => {
  it('dry-runs by default: reports rows and writes nothing', async () => {
    const report = await exportEvalPrs({
      runsDir: runsDir(), repos: [REPO], gh: fakeGh({ [REPO]: [PR_ROW] }), now: () => NOW,
    });
    expect(report.state).toBe('dry-run');
    expect(report.apply).toBe(false);
    expect(report.rows).toBe(1);
    expect(report.fetchedRows).toBe(1);
    expect(report.bytes).toBeGreaterThan(0);
    expect(report.path).toBeNull();
    expect(report.repos).toEqual([{ repo: REPO, state: 'ok', rows: 1 }]);
    await expect(stat(evalPrsExportPath(runsDir()))).rejects.toThrow();
  });

  it('apply writes the verbatim gh array at metrics/eval-prs.json', async () => {
    const rows = [PR_ROW, { ...PR_ROW, number: 11818, url: 'https://github.com/ashlrai/phantom/pull/11818' }];
    const report = await exportEvalPrs({
      runsDir: runsDir(), repos: [REPO], apply: true, gh: fakeGh({ [REPO]: rows }), now: () => NOW,
    });
    expect(report.state).toBe('written');
    expect(report.path).toBe(evalPrsExportPath(runsDir()));
    const text = await readFile(evalPrsExportPath(runsDir()), 'utf8');
    expect(EVAL_PRS_EXPORT_RELATIVE).toBe(join('metrics', 'eval-prs.json'));
    const parsed = JSON.parse(text);
    expect(Array.isArray(parsed)).toBe(true);
    expect(parsed).toHaveLength(2);
    // Verbatim pass-through: eval-report's own parser accepts every row.
    expect(parseGhPullRequests(text).rows).toHaveLength(2);
    expect(parseGhPullRequests(text).ignored).toBe(0);
  });

  it('reports missing when gh is absent and never writes', async () => {
    const report = await exportEvalPrs({
      runsDir: runsDir(), repos: [REPO], apply: true, gh: async () => null, now: () => NOW,
    });
    expect(report.state).toBe('missing');
    expect(report.rows).toBe(0);
    await expect(stat(evalPrsExportPath(runsDir()))).rejects.toThrow();
  });

  it('marks a repo failed on gh error or non-array JSON; all-fail is error', async () => {
    const gh = fakeGh({ [REPO]: 'not json' });
    const report = await exportEvalPrs({
      runsDir: runsDir(), repos: [REPO], apply: true, gh, now: () => NOW,
    });
    expect(report.state).toBe('error');
    expect(report.repos[0]).toMatchObject({ repo: REPO, state: 'failed', rows: 0 });
    expect(report.fetchedRows).toBe(0);
    await expect(stat(evalPrsExportPath(runsDir()))).rejects.toThrow();
  });

  it.each([null, '[null]', '[{}]'])('does not publish or touch a complete artifact when a repo returns %s', async (failure) => {
    const other = 'ashlrai/other';
    const options = { runsDir: runsDir(), repos: [REPO, other], apply: true, now: () => NOW };
    const partial = fakeGh({ [REPO]: [PR_ROW], [other]: failure });
    const target = evalPrsExportPath(runsDir());
    expect((await exportEvalPrs({ ...options, gh: partial })).state).toBe('degraded');
    await expect(stat(target)).rejects.toHaveProperty('code', 'ENOENT');

    const otherRow = { ...PR_ROW, url: 'https://github.com/ashlrai/other/pull/42', number: 42 };
    expect((await exportEvalPrs({ ...options, gh: fakeGh({ [REPO]: [PR_ROW], [other]: [otherRow] }) })).state).toBe('written');
    const before = await readFile(target, 'utf8');
    const beforeStat = await stat(target);
    const report = await exportEvalPrs({ ...options, gh: partial });
    expect(report).toMatchObject({ state: 'degraded', rows: 1, path: null });
    expect(report.repos.map((r) => r.state)).toEqual(['ok', 'failed']);
    expect(await readFile(target, 'utf8')).toBe(before);
    expect((await stat(target)).ino).toBe(beforeStat.ino);
    expect((await stat(target)).mtimeMs).toBe(beforeStat.mtimeMs);
  });

  it('returns failure and reports no published path for a degraded CLI apply', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      expect(await cmdFleetEvalPrsExport([
        '--runs-dir', runsDir(), '--repo', REPO, '--repo', 'ashlrai/other', '--apply', '--json',
      ], { gh: fakeGh({ [REPO]: [PR_ROW] }), now: () => NOW })).toBe(1);
      expect(JSON.parse(log.mock.calls[0]![0])).toMatchObject({ state: 'degraded', path: null });
    } finally {
      log.mockRestore();
    }
  });

  it('does not start gh when already cancelled', async () => {
    const gh = vi.fn(fakeGh({ [REPO]: [PR_ROW] }));
    const report = await exportEvalPrs({ runsDir: runsDir(), repos: [REPO], apply: true, gh, signal: AbortSignal.abort() });
    expect(report).toMatchObject({ state: 'error', detail: 'export cancelled', path: null });
    expect(gh).not.toHaveBeenCalled();
  });

  it('passes the off-tick signal to github reads and does not start more reads after abort', async () => {
    const controller = new AbortController();
    const gh = vi.fn<EvalPrsGhRunner>(async (args, signal) => {
      expect(signal).toBe(controller.signal);
      if (args[0] === '--version') return 'gh version 2.99.0';
      controller.abort();
      return JSON.stringify([PR_ROW]);
    });
    const result = await exportEvalPrs({
      runsDir: runsDir(), repos: [REPO, 'ashlrai/another', 'ashlrai/third', 'ashlrai/fourth'],
      apply: true, gh, signal: controller.signal,
    });
    expect(gh).toHaveBeenCalledTimes(2);
    expect(result).toMatchObject({ state: 'error', detail: 'export cancelled', path: null });
    await expect(stat(evalPrsExportPath(runsDir()))).rejects.toHaveProperty('code', 'ENOENT');
  });

  it('checks cancellation at the real private writer rename fence and removes staged bytes', async () => {
    const controller = new AbortController();
    const options = { runsDir: runsDir(), repos: [REPO], apply: true, now: () => NOW };
    const target = evalPrsExportPath(runsDir());
    expect((await exportEvalPrs({ ...options, gh: fakeGh({ [REPO]: [PR_ROW] }) })).state).toBe('written');
    const before = await readFile(target, 'utf8');
    publication.abortAtFence = () => controller.abort();
    const result = await exportEvalPrs({ ...options, gh: fakeGh({ [REPO]: [] }), signal: controller.signal });
    expect(result).toMatchObject({ state: 'error', detail: 'export cancelled', path: null });
    expect(await readFile(target, 'utf8')).toBe(before);
    expect(await readdir(join(runsDir(), 'metrics'))).toEqual(['eval-prs.json']);
  });

  it('discovers repos when none are given and filters invalid names', async () => {
    const seen: string[] = [];
    const gh: EvalPrsGhRunner = async (args) => {
      const key = args.join(' ');
      if (key === '--version') return 'gh version 2.99.0';
      if (key.startsWith('pr list')) {
        const repo = args[args.indexOf('--repo') + 1]!;
        seen.push(repo);
        return JSON.stringify([PR_ROW]);
      }
      return null;
    };
    const report = await exportEvalPrs({
      runsDir: runsDir(),
      discoverRepos: async () => ['bad name!', REPO, REPO.toUpperCase(), ''],
      gh, now: () => NOW,
    });
    // Duplicates collapse; 'bad name!' and '' fail CLOUD_REPO_PATTERN;
    // REPO.toUpperCase() is a distinct valid owner/name (case preserved).
    expect(report.repos.map((r) => r.repo).sort()).toEqual([REPO, REPO.toUpperCase()].sort());
    expect(report.rows).toBe(2);
    expect(seen.sort()).toEqual([REPO, REPO.toUpperCase()].sort());
  });

  it('uses discoverRepos when repos are omitted', async () => {
    const report = await exportEvalPrs({
      runsDir: runsDir(),
      discoverRepos: async () => [REPO],
      gh: fakeGh({ [REPO]: [PR_ROW] }),
      now: () => NOW,
    });
    expect(report.state).toBe('dry-run');
    expect(report.rows).toBe(1);
  });

  it('errors honestly when no valid repos resolve', async () => {
    const report = await exportEvalPrs({
      runsDir: runsDir(), repos: ['not a repo'], gh: fakeGh({}), now: () => NOW,
    });
    expect(report.state).toBe('error');
    expect(report.detail).toContain('no valid');
  });

  it('passes the documented light field set and merged:>= search to gh', async () => {
    const calls: string[][] = [];
    const gh: EvalPrsGhRunner = async (args) => {
      calls.push([...args]);
      const key = args.join(' ');
      if (key === '--version') return 'gh version 2.99.0';
      if (key.startsWith('pr list')) return '[]';
      return null;
    };
    await exportEvalPrs({ runsDir: runsDir(), repos: [REPO], days: 7, limit: 50, gh, now: () => NOW });
    const list = calls.find((c) => c[0] === 'pr' && c[1] === 'list')!;
    expect(list).toContain('--state');
    expect(list).toContain('merged');
    expect(list).toContain('--repo');
    expect(list).toContain(REPO);
    expect(list).toContain('--limit');
    expect(list[list.indexOf('--limit') + 1]).toBe('50');
    const search = list[list.indexOf('--search') + 1]!;
    expect(search).toBe('merged:>=2026-11-24');
    expect(list[list.indexOf('--json') + 1]).toBe(EVAL_PRS_FIELDS);
    // The heavy fields that break gh's node budget stay out.
    expect(EVAL_PRS_FIELDS.split(',')).toContain('author');
    expect(EVAL_PRS_FIELDS).not.toContain('statusCheckRollup');
    expect(EVAL_PRS_FIELDS).not.toContain('files');
    expect(EVAL_PRS_FIELDS).not.toContain('commits');
  });

  it('does not publish when the export would exceed the byte cap', async () => {
    // ~10 KiB bodies: two repos of 700 rows each stay under the per-repo
    // gh buffer while the merged export crosses the 12 MiB cap. A later
    // recut refuses to replace a complete artifact with a truncated one.
    const big = 'x'.repeat(10 * 1024);
    const other = 'ashlrai/other';
    const makeRows = (repo: string, offset: number) => Array.from({ length: 700 }, (_, i) => ({
      ...PR_ROW,
      number: offset + i,
      url: `https://github.com/${repo}/pull/${offset + i}`,
      mergedAt: new Date(NOW.getTime() - (offset + i) * 60_000).toISOString(),
      body: big,
    }));
    const options = {
      runsDir: runsDir(), repos: [REPO, other], apply: true, now: () => NOW,
      gh: fakeGh({ [REPO]: makeRows(REPO, 20000), [other]: makeRows(other, 30000) }),
    };
    const report = await exportEvalPrs(options);
    expect(report).toMatchObject({ state: 'degraded', path: null });
    expect(report.detail).toContain('byte limit');
    expect(report.droppedRows).toBeGreaterThan(0);
    expect(report.rows + report.droppedRows).toBe(1400);
    expect(report.bytes).toBeLessThan(MAX_EXPORT_BYTES);
    await expect(stat(evalPrsExportPath(runsDir()))).rejects.toHaveProperty('code', 'ENOENT');

    expect((await exportEvalPrs({
      runsDir: runsDir(), repos: [REPO], apply: true, gh: fakeGh({ [REPO]: [PR_ROW] }), now: () => NOW,
    })).state).toBe('written');
    const before = await readFile(evalPrsExportPath(runsDir()), 'utf8');
    const again = await exportEvalPrs(options);
    expect(again).toMatchObject({ state: 'degraded', path: null, droppedRows: report.droppedRows });
    expect(await readFile(evalPrsExportPath(runsDir()), 'utf8')).toBe(before);
  });
});
