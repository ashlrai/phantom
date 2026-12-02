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
 *     repos failing → 'error'; some failing → 'degraded' but still
 *     written, because partial real evidence beats none.
 *   - Repos come from explicit `repos` (validated owner/name) or
 *     discoverRepos/discoverFleetRepos when omitted.
 *   - MAX_EXPORT_BYTES keeps the file under eval-report's 16 MiB --prs
 *     cap by dropping the OLDEST rows first; droppedRows counts them.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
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

let scratch: string;
const NOW = new Date('2026-12-01T12:00:00Z');
const REPO = 'ashlrai/phantom';

beforeEach(async () => {
  scratch = await mkdtemp(join(tmpdir(), 'eval-prs-export-'));
});
afterEach(async () => {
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
  return async (_cwd, args) => {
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

  it('partial failure degrades but still publishes the healthy repos rows', async () => {
    const other = 'ashlrai/other';
    const gh = fakeGh({ [REPO]: [PR_ROW], [other]: null });
    const report = await exportEvalPrs({
      runsDir: runsDir(), repos: [REPO, other], apply: true, gh, now: () => NOW,
    });
    expect(report.state).toBe('degraded');
    expect(report.rows).toBe(1);
    expect(report.repos.map((r) => r.state)).toEqual(['ok', 'failed']);
    const text = await readFile(evalPrsExportPath(runsDir()), 'utf8');
    expect(parseGhPullRequests(text).rows).toHaveLength(1);
  });

  it('discovers repos when none are given and filters invalid names', async () => {
    const seen: string[] = [];
    const gh: EvalPrsGhRunner = async (_cwd, args) => {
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
      repos: ['bad name!', REPO, REPO.toUpperCase(), ''],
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
    const gh: EvalPrsGhRunner = async (_cwd, args) => {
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
    expect(EVAL_PRS_FIELDS).not.toContain('statusCheckRollup');
    expect(EVAL_PRS_FIELDS).not.toContain('files');
    expect(EVAL_PRS_FIELDS).not.toContain('commits');
  });

  it('drops oldest rows first when the export would exceed the byte cap', async () => {
    // ~10 KiB bodies: two repos of 700 rows each stay under the per-repo
    // gh buffer while the merged export crosses the 12 MiB cap.
    const big = 'x'.repeat(10 * 1024);
    const other = 'ashlrai/other';
    const makeRows = (repo: string, offset: number) => Array.from({ length: 700 }, (_, i) => ({
      ...PR_ROW,
      number: offset + i,
      url: `https://github.com/${repo}/pull/${offset + i}`,
      mergedAt: new Date(NOW.getTime() - (offset + i) * 60_000).toISOString(),
      body: big,
    }));
    const report = await exportEvalPrs({
      runsDir: runsDir(), repos: [REPO, other], apply: true,
      gh: fakeGh({ [REPO]: makeRows(REPO, 20000), [other]: makeRows(other, 30000) }),
      now: () => NOW,
    });
    expect(report.state).toBe('written');
    expect(report.droppedRows).toBeGreaterThan(0);
    expect(report.rows + report.droppedRows).toBe(1400);
    expect(report.bytes).toBeLessThanOrEqual(MAX_EXPORT_BYTES + 8);
    const text = await readFile(evalPrsExportPath(runsDir()), 'utf8');
    const kept = JSON.parse(text) as { number: number; mergedAt: string }[];
    expect(kept.length).toBe(report.rows);
    // Newest-first retention across the merged set: kept rows are the
    // most recent merges regardless of which repo served them.
    const times = kept.map((r) => Date.parse(r.mergedAt));
    expect(times).toEqual([...times].sort((a, b) => b - a));
    const all = [...makeRows(REPO, 20000), ...makeRows(other, 30000)];
    const oldestKept = Math.min(...times);
    const dropped = all.filter((r) => Date.parse(r.mergedAt) < oldestKept);
    expect(dropped.length).toBe(report.droppedRows);
  });
});
