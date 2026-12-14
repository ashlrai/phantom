import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cmdFleetSupplyWork } from '../src/core/fleet/supply-command.js';
import { SUPPLY_SPARSE_EXCLUDED, readRoadmap, readTodos } from '../src/core/fleet/supply.js';

// The checkout-local supply readers' sparse-checkout honesty, exercised
// against real temporary worktrees: `git clone --sparse` /
// `git sparse-checkout set` — the shape the documented first-verified-change
// flow teaches — marks excluded files skip-worktree in the index, so they
// exist in the repo but never reach the disk the filesystem scans read.
// Before the probe, an excluded docs/ read as a positive absence and the
// roadmap source reported ok:0 for work the checkout cannot see; now both
// readers reject with SUPPLY_SPARSE_EXCLUDED and the report names the
// materialize fix. The git spawns are real but bounded — init, add,
// commit and sparse-checkout per fixture — keeping the file in the fast
// lane beside fleet-supply-todos.test.ts's git-prefilter suite.

const git = (cwd: string, ...args: string[]) => execFileSync('git',
  ['-C', cwd, '-c', 'user.name=Tester', '-c', 'user.email=tester@example.com', '-c', 'commit.gpgsign=false', ...args],
  { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

// A real git checkout holding every file the checkout-local scans read,
// before sparse-checkout rewrites the worktree.
const supplyCheckout = () => {
  const root = mkdtempSync(join(tmpdir(), 'supply-sparse-'));
  mkdirSync(join(root, 'src', 'core'), { recursive: true });
  mkdirSync(join(root, 'docs'), { recursive: true });
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: '@ashlr/phantom' }));
  writeFileSync(join(root, 'ROADMAP.md'), '- [ ] Roadmap item\n');
  writeFileSync(join(root, 'docs', 'ROADMAP.md'), '- [ ] Docs roadmap item\n');
  writeFileSync(join(root, 'src', 'a.ts'), '// TODO(owner): fix it\n');
  writeFileSync(join(root, 'src', 'core', 'b.ts'), '// TODO(owner): core todo\n');
  git(root, 'init', '-q', '-b', 'master', '.');
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', 'init');
  return root;
};

// The runs dir the --lane queue source reads — ~/.ashlr-runs lives outside
// the checkout, so it gets its own temp tree like every other suite's.
const supplyRuns = () => {
  const root = mkdtempSync(join(tmpdir(), 'supply-runs-'));
  mkdirSync(join(root, 'queue'), { recursive: true });
  writeFileSync(join(root, 'queue', 'router-queue.md'), '');
  return root;
};

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

describe('fleet supply sparse checkout honesty', () => {
  it('reads both checkout-local sources unknown on a sparse checkout, never ok:0', async () => {
    const root = supplyCheckout();
    try {
      // Non-cone '/src/core/' materializes only src/core: ROADMAP.md,
      // docs/ROADMAP.md and src/a.ts stay in the index skip-worktree —
      // present in the repo, absent on disk.
      git(root, 'sparse-checkout', 'set', '--no-cone', '/src/core/');
      await expect(readRoadmap(root)).rejects.toMatchObject({ code: SUPPLY_SPARSE_EXCLUDED });
      await expect(readTodos(root)).rejects.toMatchObject({ code: SUPPLY_SPARSE_EXCLUDED });
      // Materializing the tree restores both reads — the skip-worktree
      // exclusion, not the content, was the verdict.
      git(root, 'sparse-checkout', 'disable');
      expect(await readRoadmap(root)).toEqual([
        { title: 'Roadmap item', source: 'ROADMAP.md:1' },
        { title: 'Docs roadmap item', source: 'docs/ROADMAP.md:1' },
      ]);
      expect(await readTodos(root)).toEqual([
        { title: 'fix it', source: 'src/a.ts:1' },
        { title: 'core todo', source: 'src/core/b.ts:1' },
      ]);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('keeps the TODO source ok when cone sparse-checkout excludes only docs/', async () => {
    const root = supplyCheckout();
    try {
      // Cone mode materializes root files and src/ but drops docs/:
      // docs/ROADMAP.md is skip-worktree while every src file stays 'H',
      // so the roadmap count is unverifiable but the TODO count is not —
      // the probe must not over-report.
      git(root, 'sparse-checkout', 'set', '--cone', 'src');
      await expect(readRoadmap(root)).rejects.toMatchObject({ code: SUPPLY_SPARSE_EXCLUDED });
      expect(await readTodos(root)).toEqual([
        { title: 'fix it', source: 'src/a.ts:1' },
        { title: 'core todo', source: 'src/core/b.ts:1' },
      ]);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('reads both sources on a sparse checkout that materializes every scanned path', async () => {
    const root = supplyCheckout();
    try {
      // Sparse-checkout is active — an excluded examples/ file tags 'S' —
      // but every path the scans read stayed 'H', so the filesystem
      // verdict stands: a probe that fired on sparse being on rather than
      // on skipped files would misreport here.
      mkdirSync(join(root, 'examples'), { recursive: true });
      writeFileSync(join(root, 'examples', 'e.txt'), 'x\n');
      git(root, 'add', '-A');
      git(root, 'commit', '-qm', 'examples');
      git(root, 'sparse-checkout', 'set', '--no-cone', '/*', '!/examples/');
      expect(await readRoadmap(root)).toEqual([
        { title: 'Roadmap item', source: 'ROADMAP.md:1' },
        { title: 'Docs roadmap item', source: 'docs/ROADMAP.md:1' },
      ]);
      expect(await readTodos(root)).toEqual([
        { title: 'fix it', source: 'src/a.ts:1' },
        { title: 'core todo', source: 'src/core/b.ts:1' },
      ]);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('reports the sparse fix on both checkout-local sources inside --lane --json', async () => {
    const checkout = supplyCheckout();
    const runs = supplyRuns();
    try {
      git(checkout, 'sparse-checkout', 'set', '--no-cone', '/src/core/');
      // The real readers run against the sparse checkout — no
      // readRoadmap/readTodos stubs — so both sources reject with the
      // sparse code and each reports unknown carrying the materialize
      // fix, not the generic readability one.
      const out: string[] = [];
      vi.spyOn(console, 'log').mockImplementation((s: string) => { out.push(s); });
      const code = await cmdFleetSupplyWork(['--lane', 'codex-personal', '--n', '5', '--json'], {
        runsDir: runs,
        readIssues: async () => [],
        checkoutRoot: async () => checkout,
        readPrRefs: async () => ({ scanned: 0, refs: new Map<number, readonly number[]>() }),
        readMergedRefs: async () => ({ refs: [], truncated: false }),
      });
      expect(code).toBe(0);
      const report = JSON.parse(out[0]!) as { sources: Record<string, { status: string; count: number | null; fix?: string }> };
      expect(report.sources.roadmap).toMatchObject({ status: 'unknown', count: null });
      expect(report.sources.todos).toMatchObject({ status: 'unknown', count: null });
      expect(report.sources.roadmap.fix).toContain('git sparse-checkout disable');
      expect(report.sources.todos.fix).toContain('git sparse-checkout disable');
      expect(report.sources.roadmap.fix).not.toContain('check it is readable');
      expect(report.sources.todos.fix).not.toContain('check it is readable');
    } finally {
      rmSync(checkout, { recursive: true, force: true });
      rmSync(runs, { recursive: true, force: true });
    }
  });

  it('reports the sparse fix on both checkout-local sources inside --contributor --json', async () => {
    const checkout = supplyCheckout();
    const runs = supplyRuns();
    try {
      git(checkout, 'sparse-checkout', 'set', '--no-cone', '/src/core/');
      // The contributor work-discovery surface reads the same sources:
      // an agent whose contributor follows the documented sparse-clone
      // first-run flow gets unknown sources naming the materialize fix,
      // never an ok:0 roadmap count for files the checkout cannot see.
      const out: string[] = [];
      vi.spyOn(console, 'log').mockImplementation((s: string) => { out.push(s); });
      const code = await cmdFleetSupplyWork(['--contributor', '--json'], {
        runsDir: runs,
        readIssues: async () => [],
        checkoutRoot: async () => checkout,
        checkoutRemoteRepos: () => ['ashlrai/phantom'],
        readPrRefs: async () => ({ scanned: 0, refs: new Map<number, readonly number[]>() }),
        readMergedRefs: async () => ({ refs: [], truncated: false }),
      });
      expect(code).toBe(0);
      const report = JSON.parse(out[0]!) as { sources: Record<string, { status: string; count: number | null; fix?: string }> };
      expect(report.sources.roadmap).toMatchObject({ status: 'unknown', count: null });
      expect(report.sources.todos).toMatchObject({ status: 'unknown', count: null });
      expect(report.sources.roadmap.fix).toContain('git sparse-checkout disable');
      expect(report.sources.todos.fix).toContain('git sparse-checkout disable');
      expect(report.sources.roadmap.fix).not.toContain('check it is readable');
      expect(report.sources.todos.fix).not.toContain('check it is readable');
    } finally {
      rmSync(checkout, { recursive: true, force: true });
      rmSync(runs, { recursive: true, force: true });
    }
  });
});
