import { readFileSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { lintRestockDocument } from '../src/core/portfolio/restock-lint.js';
import { cmdFleetSupplyWork } from '../src/core/fleet/supply-command.js';
import { checkoutRemoteRepos, remoteUrlsFromConfig } from '../src/core/fleet/repo-identity.js';
import { contributorItemFlagged, isSupplyIssue, phantomCheckoutRoot, planSupply, probeGhPresence, readIssueMergedRefs, readIssues, readOpenPrIssueRefs, readRoadmap, readTodos, supplyContributorItems, supplyIssueNumber, supplyVettingMarks, type SupplyContributorItem, type SupplyCandidate } from '../src/core/fleet/supply.js';
import { readyEnvelopeSpec } from '../src/core/fleet/unfed-market.js';
import { CONTRIBUTOR_NODE_JOIN_COMMAND, CONTRIBUTOR_READINESS_COMMAND } from '../src/core/drive/nodes/contributor.js';
import { FLEET_SUBCOMMAND_LOADERS } from '../src/cli/fleet-subcommand-registry.js';
import { cmdFleet } from '../src/cli/fleet-entry.js';

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

describe('fleet supply work', () => {
  it('deduplicates queue titles and emits parseable READY lines', () => {
    const queue = readFileSync('test/fixtures/fleet-supply/queue.md', 'utf8');
    const { lines } = planSupply([
      { title: 'Fix the first bug', source: 'src/a.ts:1' },
      { title: 'Fix the second bug', source: 'src/b.ts:2' },
      { title: 'Fix the second bug.', source: 'src/c.ts:3' },
      { title: 'Fix the third bug', source: 'ROADMAP.md:3' },
    ], queue, 'codex-personal', 5);
    expect(lines).toHaveLength(2);
    for (const line of lines) expect(line).toMatch(/^- READY RQ-[\w-]+ \(P1, pool=codex-personal, tier=work, repo=phantom, size<=200\): .+ Acceptance: .+/);
    const report = lintRestockDocument(lines.join('\n'), { isDir: () => true });
    expect(report.accepted).toHaveLength(2);
    expect(report.drops).toEqual([]);
    expect(planSupply([{ title: 'Fix the second bug', source: 'src/b.ts:2' }], lines.join('\n'), 'codex-personal', 1).lines).toEqual([]);
  });
  it('reads unchecked roadmap items and real TODO comment lines', async () => {
    const root = mkdtempSync(join(tmpdir(), 'supply-'));
    mkdirSync(join(root, 'src'));
    mkdirSync(join(root, 'docs'));
    writeFileSync(join(root, 'ROADMAP.md'), '- [ ] Do the thing\n- [x] Done\n');
    writeFileSync(join(root, 'docs', 'ROADMAP.md'), '- [ ] Docs roadmap item\n');
    writeFileSync(join(root, 'docs', 'ROADMAP-NEXT.md'), '- [ ] Next roadmap item\n- [x] Shipped\n');
    writeFileSync(join(root, 'docs', 'OTHER.md'), '- [ ] Not a roadmap file\n');
    writeFileSync(join(root, 'src', 'a.ts'), '// TODO(owner): Fix a thing\nconst s = "// TODO(owner): fake";\n');
    // The root file keeps its ROADMAP.md:N spelling; docs/ROADMAP*.md files
    // emit repo-relative docs/<name>:N refs — the same basename set
    // bets-propose's roadmap source scans, so a `- [ ]` item where the
    // project keeps its roadmap surfaces here too. Docs files sort by name,
    // so ROADMAP-NEXT.md precedes ROADMAP.md.
    expect(await readRoadmap(root)).toEqual([
      { title: 'Do the thing', source: 'ROADMAP.md:1' },
      { title: 'Next roadmap item', source: 'docs/ROADMAP-NEXT.md:1' },
      { title: 'Docs roadmap item', source: 'docs/ROADMAP.md:1' },
    ]);
    expect(await readTodos(root)).toEqual([{ title: 'Fix a thing', source: `${join('src', 'a.ts')}:1` }]);
    expect(typeof (await FLEET_SUBCOMMAND_LOADERS.supply!()).cmdFleetSupply).toBe('function');
  });

  it('reads docs/ROADMAP*.md items when no root ROADMAP.md exists', async () => {
    const root = mkdtempSync(join(tmpdir(), 'supply-'));
    try {
      // This checkout's own layout: the roadmap lives under docs/, so the
      // root file's absence is not the source's verdict — the docs scan
      // still answers.
      mkdirSync(join(root, 'docs'));
      writeFileSync(join(root, 'docs', 'ROADMAP.md'), '- [ ] Verify the milestone index\n');
      expect(await readRoadmap(root)).toEqual([
        { title: 'Verify the milestone index', source: 'docs/ROADMAP.md:1' },
      ]);
      // A docs/ROADMAP*.md directory is not absence — the same
      // missing-vs-degraded split the root file keeps.
      rmSync(join(root, 'docs', 'ROADMAP.md'));
      mkdirSync(join(root, 'docs', 'ROADMAP.md'));
      await expect(readRoadmap(root)).rejects.toThrow();
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('classifies docs/ROADMAP*.md refs as roadmap items', () => {
    const items = supplyContributorItems([
      { title: 'Docs roadmap work', source: 'docs/ROADMAP.md:3' },
      { title: 'Root roadmap work', source: 'ROADMAP.md:2' },
      { title: 'Source todo work', source: 'src/core/x.ts:9' },
    ], 5);
    expect(items.map(i => i.kind)).toEqual(['roadmap', 'roadmap', 'todo']);
    // The docs ref resolves to the same blob-URL shape the root ref does.
    expect(items[0]!.url).toBe('https://github.com/ashlrai/phantom/blob/master/docs/ROADMAP.md#L3');
  });

  it('reads an absent ROADMAP.md as an empty source, not an unknown one', async () => {
    const root = mkdtempSync(join(tmpdir(), 'supply-'));
    try {
      // No ROADMAP.md at all: the checkout verifiably has zero unchecked
      // roadmap items, so the source is ok with count 0 — the same
      // missing-vs-degraded split an absent router-queue.md gets.
      expect(await readRoadmap(root)).toEqual([]);
      // A directory at the path is not absence: the read fails and the
      // source stays unknown rather than claiming an empty roadmap.
      mkdirSync(join(root, 'ROADMAP.md'));
      await expect(readRoadmap(root)).rejects.toThrow();
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('reports the roadmap source ok with count 0 on a checkout that has none', async () => {
    const root = mkdtempSync(join(tmpdir(), 'supply-runs-'));
    const checkout = mkdtempSync(join(tmpdir(), 'supply-co-'));
    try {
      mkdirSync(join(root, 'queue'), { recursive: true });
      writeFileSync(join(root, 'queue', 'router-queue.md'), '');
      mkdirSync(join(checkout, 'src'), { recursive: true });
      writeFileSync(join(checkout, 'package.json'), JSON.stringify({ name: '@ashlr/phantom' }));
      // The real readers run here: no ROADMAP.md and no TODO comments, so
      // both checkout-local sources report ok with count 0 — not unknown.
      const { code, report } = await runSupply({
        runsDir: root,
        readIssues: async () => [],
        checkoutRoot: async () => checkout,
        readPrRefs: async () => ({ scanned: 0, refs: new Map<number, readonly number[]>() }),
      });
      expect(code).toBe(0);
      expect(report.sources.roadmap).toEqual({ status: 'ok', count: 0 });
      expect(report.sources.todos).toEqual({ status: 'ok', count: 0 });
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(checkout, { recursive: true, force: true });
    }
  });

  it('resolves the phantom checkout containing the working directory, never a foreign repo', async () => {
    const base = mkdtempSync(join(tmpdir(), 'supply-checkout-'));
    try {
      const phantom = join(base, 'phantom');
      mkdirSync(join(phantom, 'src', 'deep'), { recursive: true });
      writeFileSync(join(phantom, 'package.json'), JSON.stringify({ name: '@ashlr/phantom' }));
      // A nested package inside the checkout carries its own name and is walked past.
      mkdirSync(join(phantom, 'desktop'));
      writeFileSync(join(phantom, 'desktop', 'package.json'), JSON.stringify({ name: 'ashlr-desktop' }));
      expect(await phantomCheckoutRoot(join(phantom, 'src', 'deep'))).toBe(phantom);
      expect(await phantomCheckoutRoot(join(phantom, 'desktop'))).toBe(phantom);
      expect(await phantomCheckoutRoot(phantom)).toBe(phantom);
      // A foreign repository's own package.json does not make it a phantom checkout.
      const foreign = join(base, 'other');
      mkdirSync(foreign, { recursive: true });
      writeFileSync(join(foreign, 'package.json'), JSON.stringify({ name: 'other-repo' }));
      expect(await phantomCheckoutRoot(foreign)).toBeNull();
      // No package.json anywhere on the path is not a checkout either.
      expect(await phantomCheckoutRoot(base)).toBeNull();
    } finally { rmSync(base, { recursive: true, force: true }); }
  });

  it('reads checkout-local sources unknown outside a phantom checkout', async () => {
    const root = mkdtempSync(join(tmpdir(), 'supply-runs-'));
    try {
      mkdirSync(join(root, 'queue'), { recursive: true });
      writeFileSync(join(root, 'queue', 'router-queue.md'), '');
      const roadmap = vi.fn(async () => [{ title: 'Foreign work', source: 'ROADMAP.md:1' }]);
      const todos = vi.fn(async () => [{ title: 'Foreign todo', source: 'src/x.ts:1' }]);
      const { report } = await runSupply({ ...supplyDeps(root), checkoutRoot: async () => null, checkoutElsewhere: async () => null, readRoadmap: roadmap, readTodos: todos });
      // The issue scan is checkout-independent and still reports; the local
      // sources stay unknown — each naming the run-inside-the-clone remedy —
      // and their readers never run on a foreign tree.
      expect(report.sources.roadmap).toMatchObject({ status: 'unknown', count: null });
      expect(report.sources.todos).toMatchObject({ status: 'unknown', count: null });
      expect(report.sources.roadmap.fix).toContain('run the command from the clone');
      expect(report.sources.todos.fix).toContain('run the command from the clone');
      expect(report.sources.issues.status).toBe('ok');
      expect(roadmap).not.toHaveBeenCalled();
      expect(todos).not.toHaveBeenCalled();
      expect(report.lines).toEqual([]);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('passes the resolved checkout root to the local source readers', async () => {
    const root = mkdtempSync(join(tmpdir(), 'supply-runs-'));
    const checkout = mkdtempSync(join(tmpdir(), 'supply-co-'));
    try {
      mkdirSync(join(root, 'queue'), { recursive: true });
      writeFileSync(join(root, 'queue', 'router-queue.md'), '');
      const seen: string[] = [];
      const { report } = await runSupply({
        ...supplyDeps(root),
        checkoutRoot: async () => checkout,
        readRoadmap: async (r: string) => { seen.push(r); return []; },
        readTodos: async (r: string) => { seen.push(r); return []; },
      });
      expect(seen).toEqual([checkout, checkout]);
      expect(report.sources.roadmap.status).toBe('ok');
      expect(report.sources.todos.status).toBe('ok');
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(checkout, { recursive: true, force: true });
    }
  });

  it('admits TODO-marked and community agent-pickable issues, never PRs or noise', () => {
    const issue = (over: Record<string, unknown> = {}) => ({
      title: 'A task', number: 7, labels: [] as { name: string }[], ...over,
    });
    const labeled = (...names: string[]) => names.map(name => ({ name }));
    // TODO marker: title or label.
    expect(isSupplyIssue(issue({ title: 'TODO: fix the flaky test' }))).toBe(true);
    expect(isSupplyIssue(issue({ labels: labeled('backend', 'todo') }))).toBe(true);
    // Community starter-queue labels (CONTRIBUTING.md), matched on the label name.
    expect(isSupplyIssue(issue({ labels: labeled('good first issue') }))).toBe(true);
    expect(isSupplyIssue(issue({ labels: labeled('help wanted') }))).toBe(true);
    expect(isSupplyIssue(issue({ labels: labeled('Bug', 'Good First Issue') }))).toBe(true);
    expect(isSupplyIssue(issue({ labels: labeled('  help wanted  ') }))).toBe(true);
    // The triage lane's agent-ready mark (docs/COMMUNITY.md) admits the same way.
    expect(isSupplyIssue(issue({ labels: labeled('agent-ready') }))).toBe(true);
    expect(isSupplyIssue(issue({ labels: labeled('Agent-Ready', 'bug') }))).toBe(true);
    expect(isSupplyIssue(issue({ labels: labeled('  agent-ready  ') }))).toBe(true);
    // The phrase in a title alone is not the maintainer-applied label signal.
    expect(isSupplyIssue(issue({ title: 'is this a good first issue?' }))).toBe(false);
    expect(isSupplyIssue(issue({ labels: labeled('good first issue someday') }))).toBe(false);
    expect(isSupplyIssue(issue({ labels: labeled('agent ready') }))).toBe(false);
    // PRs, unrelated issues and malformed rows never match.
    expect(isSupplyIssue(issue({ pull_request: { url: 'x' }, labels: labeled('good first issue') }))).toBe(false);
    expect(isSupplyIssue(issue({ labels: labeled('bug', 'enhancement') }))).toBe(false);
    for (const bad of [null, undefined, 42, 'x', [], {}, { title: 't' }, { title: 't', number: 1 }, { title: 't', number: 1, labels: 'good first issue' }]) {
      expect(isSupplyIssue(bad)).toBe(false);
    }
    // A string label carries no name, so it cannot match on its own.
    expect(isSupplyIssue(issue({ labels: ['good first issue'] }))).toBe(false);
  });

  const supplyDeps = (root: string) => ({
    runsDir: root,
    readIssues: async () => [],
    readRoadmap: async () => [
      { title: 'Fix the first bug', source: 'ROADMAP.md:1' },
      { title: 'Brand new work', source: 'ROADMAP.md:2' },
    ],
    readTodos: async () => [],
    // --lane pays the same open-PR scan --contributor does: the real reader
    // hits GitHub, so every lane deps object stubs it like the contributor
    // ones do — a clean scan claims nothing. The per-issue timeline reads
    // behind the landed-work check are stubbed the same way: a clean read
    // finds no merged references, so nothing demotes.
    readPrRefs: async () => ({ scanned: 0, refs: new Map<number, readonly number[]>() }),
    readMergedRefs: async () => ({ refs: [], truncated: false }),
  });
  const queuedTitle = '- READY RQ-OLD (P1, pool=codex-personal, tier=work, repo=phantom): Fix the first bug. Acceptance: Add a test.\n';
  const runSupply = async (deps: Parameters<typeof cmdFleetSupplyWork>[1]) => {
    const out: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((s: string) => { out.push(s); });
    const code = await cmdFleetSupplyWork(['--lane', 'codex-personal', '--n', '5', '--json'], deps);
    return { code, report: JSON.parse(out[0]!) as {
      readOnly: true;
      sources: Record<string, { status: string; count: number | null; fix?: string; total?: number }>;
      lines: string[]; emitted: number; gap: number; promoted: number; promotedLeading: number;
      inFlight: { issue: number; prs: number[]; claimActivity?: string }[];
      mergedRefs: { issue: number; prs: number[]; truncated?: boolean }[];
      mergedRefsUnknown: number[];
      unmergedRefs: { issue: number; prs: number[]; truncated?: boolean }[];
      flagged: { issue: number; assigned?: true; locked?: true; triageHold?: string[]; notWorkable?: string[] }[];
    } };
  };

  it('dedupes against queue/router-queue.md under the resolved runs dir', async () => {
    const root = mkdtempSync(join(tmpdir(), 'supply-runs-'));
    try {
      mkdirSync(join(root, 'queue'), { recursive: true });
      writeFileSync(join(root, 'queue', 'router-queue.md'), queuedTitle);
      const { code, report } = await runSupply(supplyDeps(root));
      expect(code).toBe(0);
      // The --lane suggestion only reads queue, roadmap, TODOs and the
      // tracker — it writes no queue line — so the --json envelope carries
      // the same readOnly marker the sibling fleet read reports do.
      expect(report.readOnly).toBe(true);
      expect(report.sources.queue).toEqual({ status: 'ok', count: null });
      expect(report.lines).toHaveLength(1);
      expect(report.lines[0]).toContain('Brand new work');
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('honors ASHLR_RUNS_DIR for the queue read when no runsDir dep is given', async () => {
    const root = mkdtempSync(join(tmpdir(), 'supply-runs-'));
    try {
      mkdirSync(join(root, 'queue'), { recursive: true });
      writeFileSync(join(root, 'queue', 'router-queue.md'), queuedTitle);
      vi.stubEnv('ASHLR_RUNS_DIR', root);
      const { code, report } = await runSupply({ ...supplyDeps(root), runsDir: undefined });
      expect(code).toBe(0);
      expect(report.sources.queue).toEqual({ status: 'ok', count: null });
      expect(report.emitted).toBe(1);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('treats an absent router-queue.md as an empty queue and emits candidates', async () => {
    const root = mkdtempSync(join(tmpdir(), 'supply-runs-'));
    try {
      const { code, report } = await runSupply(supplyDeps(root));
      expect(code).toBe(0);
      expect(report.sources.queue).toEqual({ status: 'ok', count: null });
      expect(report.lines).toHaveLength(2);
      expect(report.emitted).toBe(2);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('reports the queue unknown and emits nothing when router-queue.md is unreadable', async () => {
    const root = mkdtempSync(join(tmpdir(), 'supply-runs-'));
    try {
      // A directory at the queue path reads as degraded: the file exists but
      // cannot be read, so deduplication cannot be verified.
      mkdirSync(join(root, 'queue', 'router-queue.md'), { recursive: true });
      const { code, report } = await runSupply(supplyDeps(root));
      expect(code).toBe(0);
      expect(report.sources.queue).toEqual({ status: 'unknown', count: null });
      expect(report.lines).toEqual([]);
      expect(report.emitted).toBe(0);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('names the router-queue.md paste target and writes nothing in text mode', async () => {
    const root = mkdtempSync(join(tmpdir(), 'supply-runs-'));
    try {
      mkdirSync(join(root, 'queue'), { recursive: true });
      const queueFile = join(root, 'queue', 'router-queue.md');
      writeFileSync(queueFile, queuedTitle);
      const before = readFileSync(queueFile, 'utf8');
      const out: string[] = [];
      vi.spyOn(console, 'log').mockImplementation((s: string) => { out.push(s); });
      expect(await cmdFleetSupplyWork(['--lane', 'codex-personal', '--n', '5'], supplyDeps(root))).toBe(0);
      const text = out.join('\n');
      expect(text).toContain('Brand new work');
      expect(text).toContain('Requested 5; found 1; gap 4.');
      expect(text).toContain(queueFile);
      expect(text).toContain('nothing was written');
      expect(readFileSync(queueFile, 'utf8')).toBe(before);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('parses --flag=value spellings the same as the space form', async () => {
    const root = mkdtempSync(join(tmpdir(), 'supply-runs-'));
    try {
      mkdirSync(join(root, 'queue'), { recursive: true });
      writeFileSync(join(root, 'queue', 'router-queue.md'), queuedTitle);
      const emitted: number[] = [];
      vi.spyOn(console, 'log').mockImplementation((s: string) => { emitted.push((JSON.parse(s) as { emitted: number }).emitted); });
      for (const args of [
        ['--lane=codex-personal', '--n=5', '--json'],
        ['--lane', 'codex-personal', '--n=5', '--json'],
        ['--lane=codex-personal', '--n', '5', '--json'],
      ]) {
        expect(await cmdFleetSupplyWork(args, supplyDeps(root))).toBe(0);
      }
      expect(emitted).toEqual([1, 1, 1]);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('emits a digit lane as preferred_lane with pool=any, never a truncated pool tag', () => {
    // restock reads pool= with [a-z-]+ only: pool=lane2 would route as "lane".
    const { lines } = planSupply([{ title: 'Fix the digit bug', source: 'src/d.ts:4' }], '', 'lane2', 3);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^- READY RQ-[\w-]+ \(P1, preferred_lane=lane2, pool=any, tier=work, repo=phantom, size<=200\): /);
    expect(lines[0]).not.toContain('pool=lane2');
    const report = lintRestockDocument(lines.join('\n'), { isDir: () => true });
    expect(report.accepted).toHaveLength(1);
    expect(report.drops).toEqual([]);
  });

  it('keeps pool=<lane> for lanes the queue pool tag can carry whole', () => {
    const { lines } = planSupply([{ title: 'Fix the hyphen bug', source: 'src/e.ts:5' }], '', 'claude-api', 3);
    expect(lines[0]).toContain('(P1, pool=claude-api, tier=work');
    expect(lines[0]).not.toContain('preferred_lane=');
  });

  it('stamps issue-sourced candidates with data_class=public and a lint-passing pointer', () => {
    // Issue text comes from the public tracker, so those suggestions are
    // public-class work — the classification the public contributor path
    // requires (unclassified work fails closed there). Checkout-local
    // sources stay unclassified: their privacy depends on the checkout.
    // "GitHub issue #N" names no file, so the candidate's guidance carries
    // the doc pointer that keeps the line inside restock lint's
    // no-file-path admission — without it the suggestion never reaches
    // the queue.
    const { lines } = planSupply([
      {
        title: 'Fix the public bug', source: 'GitHub issue #7', dataClass: 'public',
        guidance: 'Reference "Fixes #7" in the PR body so the issue closes on merge. See docs/CONTRIBUTE-WITH-AN-AGENT.md for the contribution flow.',
      },
      { title: 'Fix the local bug', source: 'src/f.ts:6' },
    ], '', 'claude-api', 5);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/\(P1, pool=claude-api, tier=work, repo=phantom, data_class=public, size<=200\): /);
    expect(lines[0]).toContain('docs/CONTRIBUTE-WITH-AN-AGENT.md');
    // The issue's own closing reference rides the Acceptance clause, so a
    // merged pull request shuts the issue instead of leaving finished work
    // listed as open supply for the next contributor.
    expect(lines[0]).toContain('Reference "Fixes #7" in the PR body');
    expect(lines[1]).not.toContain('data_class=');
    expect(lines[1]).not.toContain('CONTRIBUTE-WITH-AN-AGENT');
    const report = lintRestockDocument(lines.join('\n'), { isDir: () => true });
    expect(report.accepted).toHaveLength(2);
    expect(report.drops).toEqual([]);
    // The market readers resolve the attr into the row spec's data_class;
    // public is the floor class, so it can never exclude a lane — it only
    // classifies the work for the public path.
    for (const [index, line] of lines.entries()) {
      const job = /RQ-SUPPLY-[a-f0-9]{16}/.exec(line)![0];
      const spec = readyEnvelopeSpec(line, job);
      expect(spec).not.toBe('invalid');
      expect(spec).not.toBeNull();
      expect((spec as Record<string, unknown>)['data_class'] ?? null)
        .toBe(index === 0 ? 'public' : null);
    }
  });

  it('suggests good-first-issue candidates ahead of scan order and counts them', () => {
    // The same starter promotion --contributor applies: the maintainer's
    // 'good first issue' mark — small, well-scoped work — leads the READY
    // suggestions, matched case-insensitively like the admission check,
    // while every other candidate keeps scan order behind it.
    const { lines, promoted } = planSupply([
      { title: 'Ordinary tracker work', source: 'GitHub issue #1', dataClass: 'public' },
      { title: 'Starter tracker work', source: 'GitHub issue #2', dataClass: 'public', labels: ['bug', 'Good First Issue'] },
      { title: 'Checkout-local work', source: 'ROADMAP.md:9' },
    ], '', 'codex-personal', 5);
    expect(lines).toHaveLength(3);
    expect(lines[0]).toContain('Starter tracker work');
    expect(lines[1]).toContain('Ordinary tracker work');
    expect(lines[2]).toContain('Checkout-local work');
    expect(promoted).toBe(1);
    // Unrelated supply labels never promote: 'help wanted' and 'agent-ready'
    // mark pickable work but carry no scope order of their own.
    const plain = planSupply([
      { title: 'First', source: 'GitHub issue #3', labels: ['help wanted'] },
      { title: 'Second', source: 'GitHub issue #4', labels: ['agent-ready'] },
    ], '', 'codex-personal', 5);
    expect(plain.lines[0]).toContain('First');
    expect(plain.promoted).toBe(0);
  });

  it('lets a late-scanned starter candidate make the bounded page', () => {
    // Ranking applies before the n bound, the same order the contributor
    // page keeps: a marked issue the tracker ranked last still emits
    // instead of reading as absent supply.
    const { lines, promoted } = planSupply([
      { title: 'First ordinary', source: 'GitHub issue #1' },
      { title: 'Second ordinary', source: 'GitHub issue #2' },
      { title: 'Late starter', source: 'GitHub issue #3', labels: ['good first issue'] },
    ], '', 'codex-personal', 1);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('Late starter');
    expect(promoted).toBe(1);
  });

  it('reports promoted zero when every marked candidate was already queued', () => {
    // The count is emitted lines, not pool marks: a starter candidate the
    // queue already holds dedupes away, so the report never claims a
    // ranking the page did not carry.
    const queued = '- READY RQ-OLD (P1, pool=codex-personal, tier=work, repo=phantom): Starter work. Acceptance: Add a test.\n';
    const { lines, promoted } = planSupply([
      { title: 'Starter work', source: 'GitHub issue #2', labels: ['good first issue'] },
      { title: 'Ordinary work', source: 'GitHub issue #3' },
    ], queued, 'codex-personal', 5);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('Ordinary work');
    expect(promoted).toBe(0);
  });

  it('carries the starter-first ranking through the lane report and names it in text', async () => {
    const root = mkdtempSync(join(tmpdir(), 'supply-runs-'));
    try {
      mkdirSync(join(root, 'queue'), { recursive: true });
      writeFileSync(join(root, 'queue', 'router-queue.md'), '');
      const issueCandidate = (n: number, title: string, labels?: string[]) => ({
        title, source: `GitHub issue #${n}`, dataClass: 'public' as const, labels,
        guidance: `Reference "Fixes #${n}" in the PR body so the issue closes on merge. See docs/CONTRIBUTE-WITH-AN-AGENT.md for the contribution flow.`,
      });
      const deps = {
        ...supplyDeps(root),
        readIssues: async () => [
          issueCandidate(11, 'Plain issue work'),
          issueCandidate(12, 'Starter issue work', ['good first issue']),
        ],
        readRoadmap: async () => [],
      };
      const { code, report } = await runSupply(deps);
      expect(code).toBe(0);
      expect(report.lines[0]).toContain('Starter issue work');
      expect(report.promoted).toBe(1);
      // Text mode names the ranking once, the same sentence --contributor
      // prints for its promoted page.
      const out: string[] = [];
      vi.spyOn(console, 'log').mockImplementation((s: string) => { out.push(s); });
      expect(await cmdFleetSupplyWork(['--lane', 'codex-personal', '--n', '5'], deps)).toBe(0);
      const text = out.join('\n');
      expect(text).toContain('Candidates labelled "good first issue" are suggested first');
      // And a page with no marked candidate makes no ranking claim.
      out.length = 0;
      expect(await cmdFleetSupplyWork(['--lane', 'codex-personal', '--n', '5'], {
        ...deps,
        readIssues: async () => [issueCandidate(13, 'Only plain work')],
      })).toBe(0);
      expect(out.join('\n')).not.toContain('suggested first');
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('names the starter ranking only when a leading-tier starter actually leads', async () => {
    const root = mkdtempSync(join(tmpdir(), 'supply-runs-'));
    try {
      mkdirSync(join(root, 'queue'), { recursive: true });
      writeFileSync(join(root, 'queue', 'router-queue.md'), '');
      const issueCandidate = (n: number, title: string, extra?: { labels?: string[]; assigned?: boolean }) => ({
        title, source: `GitHub issue #${n}`, dataClass: 'public' as const, ...extra,
        guidance: `Reference "Fixes #${n}" in the PR body so the issue closes on merge. See docs/CONTRIBUTE-WITH-AN-AGENT.md for the contribution flow.`,
      });
      const out: string[] = [];
      vi.spyOn(console, 'log').mockImplementation((s: string) => { out.push(s); });
      // The only marked candidate is landed: it emits last with its
      // verify-first note, so "suggested first" would claim a front-of-page
      // ranking the demotion just contradicted — the notice stays silent
      // while the landed ranking still names itself.
      expect(await cmdFleetSupplyWork(['--lane', 'codex-personal', '--n', '5'], {
        ...supplyDeps(root),
        readIssues: async () => [
          issueCandidate(21, 'Landed starter work', { labels: ['good first issue'] }),
          issueCandidate(22, 'Clean ordinary work'),
        ],
        readMergedRefs: async (n: number) => n === 21 ? { refs: [9101], truncated: false } : { refs: [], truncated: false },
      })).toBe(0);
      let text = out.join('\n');
      expect(text).not.toContain('suggested first');
      expect(text).toContain('Possibly-landed work ranks last');
      // The only marked candidate is tracker-flagged: it emits last in the
      // flagged tier, so the same silence applies.
      out.length = 0;
      expect(await cmdFleetSupplyWork(['--lane', 'codex-personal', '--n', '5'], {
        ...supplyDeps(root),
        readIssues: async () => [
          issueCandidate(23, 'Flagged starter work', { labels: ['good first issue'], assigned: true }),
          issueCandidate(24, 'Clean ordinary work'),
        ],
      })).toBe(0);
      text = out.join('\n');
      expect(text).not.toContain('suggested first');
      expect(text).toContain('Tracker-flagged supply ranks last');
      // A clean-tier starter beside them restores the claim: it does lead.
      out.length = 0;
      expect(await cmdFleetSupplyWork(['--lane', 'codex-personal', '--n', '5'], {
        ...supplyDeps(root),
        readIssues: async () => [
          issueCandidate(25, 'Clean starter work', { labels: ['good first issue'] }),
          issueCandidate(26, 'Clean ordinary work'),
        ],
      })).toBe(0);
      text = out.join('\n');
      expect(text).toContain('Candidates labelled "good first issue" are suggested first');
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('refuses a leading-digit lane and emits preferred_lane for an embedded one', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await cmdFleetSupplyWork(['--lane', '3pool', '--n', '5'])).toBe(2);
    expect(err.mock.calls.at(-1)?.[0]).toContain('phm fleet supply --lane <lane>');
    const root = mkdtempSync(join(tmpdir(), 'supply-runs-'));
    try {
      mkdirSync(join(root, 'queue'), { recursive: true });
      writeFileSync(join(root, 'queue', 'router-queue.md'), '');
      const out: string[] = [];
      vi.spyOn(console, 'log').mockImplementation((s: string) => { out.push(s); });
      expect(await cmdFleetSupplyWork(['--lane', 'lane2', '--n', '5', '--json'], supplyDeps(root))).toBe(0);
      const report = JSON.parse(out[0]!) as { lines: string[] };
      expect(report.lines).toHaveLength(2);
      for (const line of report.lines) {
        expect(line).toContain('preferred_lane=lane2, pool=any');
        expect(line).not.toContain('pool=lane2');
      }
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('excludes issue candidates an open pull request already closes and names them in inFlight', async () => {
    const root = mkdtempSync(join(tmpdir(), 'supply-runs-'));
    try {
      mkdirSync(join(root, 'queue'), { recursive: true });
      writeFileSync(join(root, 'queue', 'router-queue.md'), '');
      const issueCandidate = (n: number, title: string) => ({
        title, source: `GitHub issue #${n}`, dataClass: 'public' as const,
        guidance: `Reference "Fixes #${n}" in the PR body so the issue closes on merge. See docs/CONTRIBUTE-WITH-AN-AGENT.md for the contribution flow.`,
      });
      const { code, report } = await runSupply({
        ...supplyDeps(root),
        readIssues: async () => [
          issueCandidate(8585, 'Claimed by an open pull request'),
          issueCandidate(8582, 'Still open supply'),
        ],
        readPrRefs: async () => ({ scanned: 4, refs: new Map<number, readonly number[]>([[8585, [12002, 12001]]]) }),
      });
      expect(code).toBe(0);
      expect(report.sources.prs).toEqual({ status: 'ok', count: 4 });
      // The claimed issue never reaches a READY line — queuing it would
      // duplicate work an open pull request already does — while the
      // unclaimed issue and the checkout-local candidates still emit, and
      // the skipped claim is named, never silent.
      expect(report.lines.some(l => l.includes('Claimed by an open pull request'))).toBe(false);
      expect(report.lines.some(l => l.includes('Still open supply'))).toBe(true);
      expect(report.lines.some(l => l.includes('Brand new work'))).toBe(true);
      expect(report.inFlight).toEqual([{ issue: 8585, prs: [12001, 12002] }]);
      // The exclusion happened before the page bound: emitted counts only
      // what actually suggests, so found never silently shrinks.
      expect(report.emitted).toBe(report.lines.length);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('carries the claiming pull requests\' freshest update on lane-mode in-flight entries', async () => {
    const root = mkdtempSync(join(tmpdir(), 'supply-runs-'));
    try {
      mkdirSync(join(root, 'queue'), { recursive: true });
      writeFileSync(join(root, 'queue', 'router-queue.md'), '');
      const { code, report } = await runSupply({
        ...supplyDeps(root),
        readIssues: async () => [{
          title: 'Claimed issue work', source: 'GitHub issue #8585', dataClass: 'public' as const,
          guidance: 'Reference "Fixes #8585" in the PR body so the issue closes on merge. See docs/CONTRIBUTE-WITH-AN-AGENT.md for the contribution flow.',
        }],
        readPrRefs: async () => ({ scanned: 2, refs: new Map<number, readonly number[]>([[8585, [12001]]]),
          claimActivity: new Map<number, string>([[8585, '2026-11-20T10:00:00Z']]) }),
      });
      expect(code).toBe(0);
      // The held-back candidate's claim carries the freshness read the
      // contributor view prints — a live claim and a possibly abandoned
      // one stop reading identically to the operator too.
      expect(report.inFlight).toEqual([{ issue: 8585, prs: [12001], claimActivity: '2026-11-20T10:00:00Z' }]);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('emits every candidate and names nothing in inFlight when the PR scan finds no claims', async () => {
    const root = mkdtempSync(join(tmpdir(), 'supply-runs-'));
    try {
      mkdirSync(join(root, 'queue'), { recursive: true });
      writeFileSync(join(root, 'queue', 'router-queue.md'), '');
      const { code, report } = await runSupply({
        ...supplyDeps(root),
        readIssues: async () => [{
          title: 'Unclaimed issue work', source: 'GitHub issue #8583', dataClass: 'public' as const,
          guidance: 'Reference "Fixes #8583" in the PR body so the issue closes on merge. See docs/CONTRIBUTE-WITH-AN-AGENT.md for the contribution flow.',
        }],
        readPrRefs: async () => ({ scanned: 7, refs: new Map<number, readonly number[]>([[9999, [1]]]) }),
      });
      expect(code).toBe(0);
      // A claim on an issue that is not a supply candidate excludes nothing:
      // inFlight names skipped candidates only, not every ref the scan saw.
      expect(report.sources.prs).toEqual({ status: 'ok', count: 7 });
      expect(report.inFlight).toEqual([]);
      expect(report.lines.some(l => l.includes('Unclaimed issue work'))).toBe(true);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('reports the PR source unknown with its fix and excludes nothing when the scan fails', async () => {
    const root = mkdtempSync(join(tmpdir(), 'supply-runs-'));
    try {
      mkdirSync(join(root, 'queue'), { recursive: true });
      writeFileSync(join(root, 'queue', 'router-queue.md'), '');
      const { code, report } = await runSupply({
        ...supplyDeps(root),
        readIssues: async () => [{
          title: 'Maybe claimed issue work', source: 'GitHub issue #8585', dataClass: 'public' as const,
          guidance: 'Reference "Fixes #8585" in the PR body so the issue closes on merge. See docs/CONTRIBUTE-WITH-AN-AGENT.md for the contribution flow.',
        }],
        readPrRefs: async () => { throw new Error('github unavailable'); },
        ghPresence: () => 'ok',
      });
      expect(code).toBe(0);
      // An unverifiable claim check degrades like every supply source: the
      // source reports unknown with the remediation — never a guessed "no
      // claims" — and no candidate is excluded on a check that never ran.
      expect(report.sources.prs).toMatchObject({ status: 'unknown', count: null });
      expect(report.sources.prs.fix).toContain('gh auth login');
      expect(report.inFlight).toEqual([]);
      expect(report.lines.some(l => l.includes('Maybe claimed issue work'))).toBe(true);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('names installing gh in the lane-mode fix when the machine provably has none', async () => {
    const root = mkdtempSync(join(tmpdir(), 'supply-runs-'));
    try {
      mkdirSync(join(root, 'queue'), { recursive: true });
      writeFileSync(join(root, 'queue', 'router-queue.md'), '');
      const { code, report } = await runSupply({
        ...supplyDeps(root),
        readPrRefs: async () => { throw new Error('github unavailable'); },
        ghPresence: () => 'absent',
      });
      expect(code).toBe(0);
      // "Sign in to gh" is impossible advice where the binary is absent, so
      // the fix names the install first — the same remediation --contributor
      // prints for its GitHub sources.
      expect(report.sources.prs.fix).toContain('gh is not installed on this machine');
      expect(report.sources.prs.fix).toContain('install gh from https://cli.github.com and run `gh auth login`');
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('prints the in-flight skip notice and unknown-source fixes in text mode', async () => {
    const root = mkdtempSync(join(tmpdir(), 'supply-runs-'));
    try {
      mkdirSync(join(root, 'queue'), { recursive: true });
      writeFileSync(join(root, 'queue', 'router-queue.md'), '');
      const out: string[] = [];
      vi.spyOn(console, 'log').mockImplementation((s: string) => { out.push(s); });
      expect(await cmdFleetSupplyWork(['--lane', 'codex-personal', '--n', '5'], {
        ...supplyDeps(root),
        readIssues: async () => [{
          title: 'Claimed issue work', source: 'GitHub issue #8585', dataClass: 'public' as const,
          guidance: 'Reference "Fixes #8585" in the PR body so the issue closes on merge. See docs/CONTRIBUTE-WITH-AN-AGENT.md for the contribution flow.',
        }],
        readPrRefs: async () => ({ scanned: 2, refs: new Map<number, readonly number[]>([[8585, [12001]]]),
          claimActivity: new Map<number, string>([[8585, '2026-11-20T10:00:00Z']]) }),
        readRoadmap: async () => { throw new Error('EACCES'); },
        checkoutRoot: async () => root,
      })).toBe(0);
      const text = out.join('\n');
      // The skip is named before the counts with the issue and its PR, and
      // the held-back candidate never prints as a READY line. The claim's
      // verified last-activity date rides the entry — a live claim and a
      // possibly abandoned one stop reading identically.
      expect(text).toContain('Skipped 1 issue candidate an open pull request already closes');
      expect(text).toContain('issue #8585 (PR 12001; claim activity 2026-11-20)');
      expect(text).not.toContain('Claimed issue work');
      // The same remediation block --contributor prints: the failed roadmap
      // read inside a checkout names the file remedy, matching its JSON fix.
      expect(text).toContain('A source that reports unknown could not be read — it is not empty:');
      expect(text).toContain('roadmap: could not read the roadmap files (ROADMAP.md or docs/ROADMAP*.md) inside the phantom checkout — check it is readable');
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('ranks possibly-landed candidates behind verified-clean supply and notes emitted landed lines', () => {
    // The same landed-work evidence --contributor marks: a merged PR that
    // referenced the issue without closing it means related work may already
    // be on master. planSupply demotes those candidates behind every clean
    // one — a landed starter never outranks clean ordinary work — and an
    // emitted landed line carries the verify-first note naming the PRs.
    const { lines, promoted } = planSupply([
      { title: 'Landed starter work', source: 'GitHub issue #1', labels: ['good first issue'], landedRefs: [9001] },
      { title: 'Clean ordinary work', source: 'GitHub issue #2' },
      { title: 'Clean starter work', source: 'GitHub issue #3', labels: ['good first issue'] },
      { title: 'Landed ordinary work', source: 'GitHub issue #4', landedRefs: [9002, 9003] },
    ], '', 'codex-personal', 5);
    expect(lines).toHaveLength(4);
    // Clean tier keeps starter-first order, then the landed tier does too.
    expect(lines[0]).toContain('Clean starter work');
    expect(lines[1]).toContain('Clean ordinary work');
    expect(lines[2]).toContain('Landed starter work');
    expect(lines[3]).toContain('Landed ordinary work');
    // Both emitted starter lines count as promoted — the mark still reached
    // the page inside its tier.
    expect(promoted).toBe(2);
    // Only landed lines carry the note, naming the merged PRs to verify.
    expect(lines[0]).not.toContain('merged pull request');
    expect(lines[1]).not.toContain('merged pull request');
    expect(lines[2]).toContain('merged pull request #9001 referenced this issue');
    expect(lines[2]).toContain('verify the remaining scope before implementing');
    expect(lines[3]).toContain('merged pull requests #9002, #9003 referenced this issue');
    // The bound applies after the landed demotion: clean supply fills the
    // page first, so a landed candidate beyond it never emits.
    const bounded = planSupply([
      { title: 'Landed work', source: 'GitHub issue #5', landedRefs: [9004] },
      { title: 'First clean', source: 'GitHub issue #6' },
      { title: 'Second clean', source: 'GitHub issue #7' },
    ], '', 'codex-personal', 2);
    expect(bounded.lines).toHaveLength(2);
    expect(bounded.lines.some(l => l.includes('Landed work'))).toBe(false);
    // An empty or invalid refs list is no landed verdict: the candidate
    // stays clean and unmarked, the same unknown-stays-unknown rule.
    const clean = planSupply([
      { title: 'Empty refs', source: 'GitHub issue #8', landedRefs: [] },
      { title: 'Bad refs', source: 'GitHub issue #9', landedRefs: [0, -4] },
    ], '', 'codex-personal', 5);
    expect(clean.lines[0]).toContain('Empty refs');
    expect(clean.lines[1]).toContain('Bad refs');
    expect(clean.lines.join('\n')).not.toContain('merged pull request');
  });

  it('notes prior-attempt candidates in-band without demoting them', () => {
    // The same closed-unmerged evidence --contributor marks: a pull request
    // that referenced the issue and closed without merging is a completed
    // attempt that landed nothing. planSupply keeps the candidate in its
    // tier — nothing landed, so there is no landed-work verdict to verify
    // against — and an emitted line carries the check-first note naming
    // the PRs so the worker checks master and the closed PR first.
    const { lines } = planSupply([
      { title: 'Attempted ordinary work', source: 'GitHub issue #1', unmergedRefs: [9001] },
      { title: 'Clean starter work', source: 'GitHub issue #2', labels: ['good first issue'] },
      { title: 'Clean ordinary work', source: 'GitHub issue #3' },
      { title: 'Attempted landed work', source: 'GitHub issue #4', landedRefs: [9002], unmergedRefs: [9003, 9004] },
    ], '', 'codex-personal', 5);
    expect(lines).toHaveLength(4);
    // Clean tier keeps starter-first order, then the landed tier: the
    // attempted-only candidate keeps its clean position ahead of the
    // landed one — the unmerged evidence never demotes.
    const order = ['Clean starter work', 'Attempted ordinary work', 'Clean ordinary work', 'Attempted landed work'];
    const positions = order.map(title => lines.findIndex(l => l.includes(title)));
    expect(positions.every((p, i) => p >= 0 && (i === 0 || p > positions[i - 1]!))).toBe(true);
    // The attempted line names the closed-unmerged PR and the check-first
    // instruction; clean lines carry no such note.
    expect(lines[0]).not.toContain('closed without merging');
    expect(lines[2]).not.toContain('closed without merging');
    expect(lines[1]).toContain('pull request #9001 referenced this issue but closed without merging');
    expect(lines[1]).toContain('a prior attempt that landed nothing');
    expect(lines[1]).toContain('check whether the work landed another way or was rejected before implementing');
    // A candidate carrying both outcomes names both notes — the landed
    // verify-first evidence and the prior-attempt evidence are
    // independent doubts on the same line.
    expect(lines[3]).toContain('merged pull request #9002 referenced this issue');
    expect(lines[3]).toContain('pull requests #9003, #9004 referenced this issue but closed without merging');
    // An absent or invalid refs list is no attempt verdict: the candidate
    // stays unmarked, the same unknown-stays-unknown rule landedRefs keeps.
    const clean = planSupply([
      { title: 'Empty refs', source: 'GitHub issue #8', unmergedRefs: [] },
      { title: 'Bad refs', source: 'GitHub issue #9', unmergedRefs: [0, -4] },
    ], '', 'codex-personal', 5);
    expect(clean.lines[0]).toContain('Empty refs');
    expect(clean.lines[1]).toContain('Bad refs');
    expect(clean.lines.join('\n')).not.toContain('closed without merging');
  });

  it('demotes issue candidates a merged pull request referenced and names them in mergedRefs', async () => {
    const root = mkdtempSync(join(tmpdir(), 'supply-runs-'));
    try {
      mkdirSync(join(root, 'queue'), { recursive: true });
      writeFileSync(join(root, 'queue', 'router-queue.md'), '');
      const issueCandidate = (n: number, title: string, labels?: string[]) => ({
        title, source: `GitHub issue #${n}`, dataClass: 'public' as const, labels,
        guidance: `Reference "Fixes #${n}" in the PR body so the issue closes on merge. See docs/CONTRIBUTE-WITH-AN-AGENT.md for the contribution flow.`,
      });
      const seen: number[] = [];
      const { code, report } = await runSupply({
        ...supplyDeps(root),
        readIssues: async () => [
          issueCandidate(8582, 'Landed starter work', ['good first issue']),
          issueCandidate(8583, 'Clean ordinary work'),
          issueCandidate(8584, 'Clean starter work', ['good first issue']),
        ],
        readMergedRefs: async (issue: number) => {
          seen.push(issue);
          return issue === 8582 ? { refs: [8634], truncated: false } : { refs: [], truncated: false };
        },
      });
      expect(code).toBe(0);
      // Every open issue candidate's timeline is read — ranking needs the
      // verdict before the page bound — while checkout-local candidates
      // have no issue number to check.
      expect(seen.sort()).toEqual([8582, 8583, 8584]);
      expect(report.sources.timelines).toEqual({ status: 'ok', count: 3 });
      expect(report.mergedRefs).toEqual([{ issue: 8582, prs: [8634] }]);
      expect(report.mergedRefsUnknown).toEqual([]);
      // The landed starter demotes behind both clean candidates despite its
      // mark: clean starter, clean ordinary, then the landed line last with
      // its verify-first note — suggested, never dropped.
      const titles = ['Clean starter work', 'Clean ordinary work', 'Landed starter work'];
      const landedAt = report.lines.findIndex(l => l.includes('Landed starter work'));
      expect(landedAt).toBeGreaterThanOrEqual(0);
      expect(report.lines[landedAt]).toContain('merged pull request #8634 referenced this issue');
      for (const title of titles.slice(0, 2)) {
        expect(report.lines.findIndex(l => l.includes(title))).toBeLessThan(landedAt);
      }
      expect(report.lines.filter(l => l.includes('merged pull request'))).toHaveLength(1);
      // Both emitted starter lines count as promoted, landed tier included —
      // but only the clean starter leads, so promotedLeading is the count the
      // "suggested first" verdict may claim, the same split the text notice
      // reads and a --json consumer cannot re-derive from the READY lines.
      expect(report.promoted).toBe(2);
      expect(report.promotedLeading).toBe(1);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('reports promotedLeading zero when every emitted starter demoted off the leading tier', async () => {
    // The --json half of the text notice's first-place gate: `promoted`
    // counts every starter line the page carried, but a page whose marked
    // candidates all landed or flagged emits them last — promotedLeading
    // stays zero there, so a consumer never reads "starter work listed"
    // as "starter work suggested first".
    const root = mkdtempSync(join(tmpdir(), 'supply-runs-'));
    try {
      mkdirSync(join(root, 'queue'), { recursive: true });
      writeFileSync(join(root, 'queue', 'router-queue.md'), '');
      const issueCandidate = (n: number, title: string, extra?: { labels?: string[]; assigned?: boolean }) => ({
        title, source: `GitHub issue #${n}`, dataClass: 'public' as const, ...extra,
        guidance: `Reference "Fixes #${n}" in the PR body so the issue closes on merge. See docs/CONTRIBUTE-WITH-AN-AGENT.md for the contribution flow.`,
      });
      const { code, report } = await runSupply({
        ...supplyDeps(root),
        readIssues: async () => [
          issueCandidate(8601, 'Landed starter work', { labels: ['good first issue'] }),
          issueCandidate(8602, 'Flagged starter work', { labels: ['good first issue'], assigned: true }),
          issueCandidate(8603, 'Clean ordinary work'),
        ],
        // The landed starter's merged reference demotes it; the flagged
        // starter's tracker assignment does the same — neither leads.
        readMergedRefs: async (issue: number) =>
          issue === 8601 ? { refs: [8700], truncated: false } : { refs: [], truncated: false },
      });
      expect(code).toBe(0);
      expect(report.promoted).toBe(2);
      expect(report.promotedLeading).toBe(0);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('reports the timeline source unknown and demotes nothing when every merged-refs read fails', async () => {
    const root = mkdtempSync(join(tmpdir(), 'supply-runs-'));
    try {
      mkdirSync(join(root, 'queue'), { recursive: true });
      writeFileSync(join(root, 'queue', 'router-queue.md'), '');
      const { code, report } = await runSupply({
        ...supplyDeps(root),
        readIssues: async () => [{
          title: 'Maybe landed issue work', source: 'GitHub issue #8585', dataClass: 'public' as const,
          guidance: 'Reference "Fixes #8585" in the PR body so the issue closes on merge. See docs/CONTRIBUTE-WITH-AN-AGENT.md for the contribution flow.',
        }],
        readMergedRefs: async () => null,
        ghPresence: () => 'ok',
      });
      expect(code).toBe(0);
      // An unverifiable landed-work check degrades like the PR scan: the
      // source reports unknown with the remediation — never a guessed
      // "nothing merged" — no candidate demotes on a check that never ran,
      // and the issue is named so an absent mergedRefs entry is never
      // mistaken for verified-clean.
      expect(report.sources.timelines).toMatchObject({ status: 'unknown', count: null });
      expect(report.sources.timelines.fix).toContain('gh auth login');
      expect(report.mergedRefs).toEqual([]);
      expect(report.mergedRefsUnknown).toEqual([8585]);
      expect(report.lines.some(l => l.includes('Maybe landed issue work'))).toBe(true);
      expect(report.lines.join('\n')).not.toContain('merged pull request');
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('demotes on a page-bound-truncated timeline and names the issue unknown', async () => {
    const root = mkdtempSync(join(tmpdir(), 'supply-runs-'));
    try {
      mkdirSync(join(root, 'queue'), { recursive: true });
      writeFileSync(join(root, 'queue', 'router-queue.md'), '');
      const issueCandidate = (n: number, title: string) => ({
        title, source: `GitHub issue #${n}`, dataClass: 'public' as const,
        guidance: `Reference "Fixes #${n}" in the PR body so the issue closes on merge. See docs/CONTRIBUTE-WITH-AN-AGENT.md for the contribution flow.`,
      });
      const { code, report } = await runSupply({
        ...supplyDeps(root),
        readIssues: async () => [
          issueCandidate(8585, 'Truncated landed work'),
          issueCandidate(8586, 'Clean work'),
        ],
        readMergedRefs: async (issue: number) => issue === 8585
          ? { refs: [12099], truncated: true }
          : { refs: [], truncated: false },
      });
      expect(code).toBe(0);
      // The walk found a real merged reference inside the bound, so the
      // candidate demotes — flagged truncated — but pages past the bound
      // were never read, so the issue joins mergedRefsUnknown like an
      // unreadable one: the found set is a lower bound, never the whole
      // reference set.
      expect(report.mergedRefs).toEqual([{ issue: 8585, prs: [12099], truncated: true }]);
      expect(report.mergedRefsUnknown).toEqual([8585]);
      // The truncated walk still returned, so the source reports ok with the
      // real read count — and partial, since the marks derived from it are a
      // lower bound on the references that exist.
      expect(report.sources.timelines).toEqual({ status: 'ok', count: 2, partial: true });
      const landedAt = report.lines.findIndex(l => l.includes('Truncated landed work'));
      const cleanAt = report.lines.findIndex(l => l.includes('Clean work'));
      expect(landedAt).toBeGreaterThan(cleanAt);
      expect(report.lines[landedAt]).toContain('merged pull request #12099 referenced this issue');
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('reports closed-unmerged attempts under unmergedRefs and notes emitted lines without demoting', async () => {
    const root = mkdtempSync(join(tmpdir(), 'supply-runs-'));
    try {
      mkdirSync(join(root, 'queue'), { recursive: true });
      writeFileSync(join(root, 'queue', 'router-queue.md'), '');
      const issueCandidate = (n: number, title: string) => ({
        title, source: `GitHub issue #${n}`, dataClass: 'public' as const,
        guidance: `Reference "Fixes #${n}" in the PR body so the issue closes on merge. See docs/CONTRIBUTE-WITH-AN-AGENT.md for the contribution flow.`,
      });
      const { code, report } = await runSupply({
        ...supplyDeps(root),
        readIssues: async () => [
          issueCandidate(8585, 'Attempted issue work'),
          issueCandidate(8586, 'Clean issue work'),
        ],
        readMergedRefs: async (issue: number) => issue === 8585
          ? { refs: [], truncated: false, unmerged: [8587] }
          : { refs: [], truncated: false },
      });
      expect(code).toBe(0);
      // The report names the attempt in the same {issue, prs} shape
      // mergedRefs keeps — the same coverage every checked candidate gets,
      // not just the emitted page.
      expect(report.unmergedRefs).toEqual([{ issue: 8585, prs: [8587] }]);
      expect(report.mergedRefs).toEqual([]);
      expect(report.mergedRefsUnknown).toEqual([]);
      // Nothing landed through the closed PR, so the candidate keeps its
      // clean-tier position — scan order puts the attempted issue first —
      // and the emitted line names the PR in-band as check-first evidence.
      const attemptedAt = report.lines.findIndex(l => l.includes('Attempted issue work'));
      const cleanAt = report.lines.findIndex(l => l.includes('Clean issue work'));
      expect(attemptedAt).toBeGreaterThanOrEqual(0);
      expect(attemptedAt).toBeLessThan(cleanAt);
      expect(report.lines[attemptedAt]).toContain('pull request #8587 referenced this issue but closed without merging');
      expect(report.lines[attemptedAt]).toContain('a prior attempt that landed nothing');
      expect(report.lines[attemptedAt]).toContain('check whether the work landed another way or was rejected before implementing');
      expect(report.lines.filter(l => l.includes('closed without merging'))).toHaveLength(1);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('flags a page-bound-truncated unmerged walk as partial evidence in the lane report', async () => {
    const root = mkdtempSync(join(tmpdir(), 'supply-runs-'));
    try {
      mkdirSync(join(root, 'queue'), { recursive: true });
      writeFileSync(join(root, 'queue', 'router-queue.md'), '');
      const issueCandidate = (n: number, title: string) => ({
        title, source: `GitHub issue #${n}`, dataClass: 'public' as const,
        guidance: `Reference "Fixes #${n}" in the PR body so the issue closes on merge. See docs/CONTRIBUTE-WITH-AN-AGENT.md for the contribution flow.`,
      });
      const { code, report } = await runSupply({
        ...supplyDeps(root),
        readIssues: async () => [
          issueCandidate(8585, 'Attempted issue work'),
          issueCandidate(8586, 'Clean issue work'),
        ],
        readMergedRefs: async (issue: number) => issue === 8585
          ? { refs: [], truncated: true, unmerged: [8700] }
          : { refs: [], truncated: false },
      });
      expect(code).toBe(0);
      // The walk found a real closed-unmerged reference inside the bound,
      // so the entry carries it — flagged truncated, a lower bound on the
      // attempts that exist — and the issue joins mergedRefsUnknown like
      // the merged half's truncated reads: pages past the bound were never
      // read, so the check stays open alongside the found evidence.
      expect(report.unmergedRefs).toEqual([{ issue: 8585, prs: [8700], truncated: true }]);
      expect(report.mergedRefsUnknown).toEqual([8585]);
      expect(report.sources.timelines).toEqual({ status: 'ok', count: 2, partial: true });
      // The found attempt is still real evidence: the emitted line names
      // it in-band even though the walk was partial.
      const attemptedAt = report.lines.findIndex(l => l.includes('Attempted issue work'));
      expect(report.lines[attemptedAt]).toContain('pull request #8700 referenced this issue but closed without merging');
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('reads no timelines and reports the source ok-empty when no issue candidates exist', async () => {
    const root = mkdtempSync(join(tmpdir(), 'supply-runs-'));
    try {
      mkdirSync(join(root, 'queue'), { recursive: true });
      writeFileSync(join(root, 'queue', 'router-queue.md'), '');
      const readMergedRefs = vi.fn(async () => ({ refs: [] as const, truncated: false }));
      const { code, report } = await runSupply({
        ...supplyDeps(root),
        readIssues: async () => [],
        readMergedRefs,
      });
      expect(code).toBe(0);
      // Checkout-local candidates have no issue number to check, so the
      // timeline read never runs — and the source reports ok with count 0,
      // the same positive-empty read an absent ROADMAP.md gets.
      expect(readMergedRefs).not.toHaveBeenCalled();
      expect(report.sources.timelines).toEqual({ status: 'ok', count: 0 });
      expect(report.mergedRefs).toEqual([]);
      expect(report.mergedRefsUnknown).toEqual([]);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('prints the landed ranking, the verify-first line note and the unknown-check notice in text mode', async () => {
    const root = mkdtempSync(join(tmpdir(), 'supply-runs-'));
    try {
      mkdirSync(join(root, 'queue'), { recursive: true });
      writeFileSync(join(root, 'queue', 'router-queue.md'), '');
      const issueCandidate = (n: number, title: string) => ({
        title, source: `GitHub issue #${n}`, dataClass: 'public' as const,
        guidance: `Reference "Fixes #${n}" in the PR body so the issue closes on merge. See docs/CONTRIBUTE-WITH-AN-AGENT.md for the contribution flow.`,
      });
      const out: string[] = [];
      vi.spyOn(console, 'log').mockImplementation((s: string) => { out.push(s); });
      expect(await cmdFleetSupplyWork(['--lane', 'codex-personal', '--n', '5'], {
        ...supplyDeps(root),
        readIssues: async () => [issueCandidate(8582, 'Landed work'), issueCandidate(8585, 'Unchecked work')],
        readMergedRefs: async (issue: number) => issue === 8582
          ? { refs: [8634], truncated: false }
          : null,
        ghPresence: () => 'ok',
      })).toBe(0);
      const text = out.join('\n');
      // The landed candidate's own line carries the verify-first note
      // naming the merged PR — the instruction reaches the worker in-band.
      expect(text).toContain('merged pull request #8634 referenced this issue');
      expect(text).toContain('verify the remaining scope before implementing');
      // The ranking is named once, like the in-flight skip notice.
      expect(text).toContain('Possibly-landed work ranks last');
      expect(text).toContain('issue #8582 (PR 8634)');
      // And the issue whose timeline check failed is named once — an
      // absent mark there is an unrun check, not verified-clean.
      expect(text.match(/merged-reference check did not complete/g)).toHaveLength(1);
      expect(text).toContain('neither confirmed nor ruled out');
      // The source line and its caveat carry the same partial reading: one
      // timeline read returned, so the marks are a lower bound, not a miss.
      expect(text).toContain('timelines: 1 (partial)');
      expect(text).toContain('prior-attempt marks, are a lower bound');
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('prints the prior-attempt notice and the check-first line note in text mode', async () => {
    const root = mkdtempSync(join(tmpdir(), 'supply-runs-'));
    try {
      mkdirSync(join(root, 'queue'), { recursive: true });
      writeFileSync(join(root, 'queue', 'router-queue.md'), '');
      const issueCandidate = (n: number, title: string) => ({
        title, source: `GitHub issue #${n}`, dataClass: 'public' as const,
        guidance: `Reference "Fixes #${n}" in the PR body so the issue closes on merge. See docs/CONTRIBUTE-WITH-AN-AGENT.md for the contribution flow.`,
      });
      const out: string[] = [];
      vi.spyOn(console, 'log').mockImplementation((s: string) => { out.push(s); });
      expect(await cmdFleetSupplyWork(['--lane', 'codex-personal', '--n', '5'], {
        ...supplyDeps(root),
        readIssues: async () => [issueCandidate(8585, 'Attempted work'), issueCandidate(8586, 'Clean work')],
        readMergedRefs: async (issue: number) => issue === 8585
          ? { refs: [], truncated: false, unmerged: [8587] }
          : { refs: [], truncated: false },
      })).toBe(0);
      const text = out.join('\n');
      // The attempted candidate's own line carries the check-first note
      // naming the closed-unmerged PR — the instruction reaches the
      // worker in-band, the same way the landed note does.
      expect(text).toContain('pull request #8587 referenced this issue but closed without merging');
      expect(text).toContain('a prior attempt that landed nothing');
      // The evidence is named once in a summary notice like the landed
      // ranking's — and it claims no demotion, because none happens.
      expect(text.match(/Prior attempts closed unmerged/g)).toHaveLength(1);
      expect(text).toContain('issue #8585 (PR 8587)');
      expect(text).toContain('never demote');
      // The notice sits between the READY lines and the counts, after the
      // landed ranking block — the attempted issue emitted first in scan
      // order, proving the suggestion kept its clean-tier position.
      const attemptedLine = text.indexOf('READY RQ-SUPPLY-');
      const noticeAt = text.indexOf('Prior attempts closed unmerged');
      expect(attemptedLine).toBeGreaterThanOrEqual(0);
      expect(noticeAt).toBeGreaterThan(attemptedLine);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('ranks tracker-flagged candidates behind clean and landed supply and notes emitted flagged lines', () => {
    // The same vetting marks --contributor reports: an assigned, locked,
    // triage-held or not-workable-labelled issue is weaker supply — the
    // marks can be stale, so planSupply demotes rather than drops, trailing
    // even possibly-landed work, and an emitted flagged line carries the
    // verify-first note naming the marks.
    const { lines, promoted } = planSupply([
      { title: 'Flagged starter work', source: 'GitHub issue #1', labels: ['good first issue'], assigned: true },
      { title: 'Clean ordinary work', source: 'GitHub issue #2' },
      { title: 'Landed ordinary work', source: 'GitHub issue #3', landedRefs: [9001] },
      { title: 'Clean starter work', source: 'GitHub issue #4', labels: ['good first issue'] },
      { title: 'Flagged held work', source: 'GitHub issue #5', labels: ['agent-ready', 'needs-info'] },
      { title: 'Flagged unworkable work', source: 'GitHub issue #6', labels: ['wontfix'] },
      { title: 'Flagged landed work', source: 'GitHub issue #7', locked: true, landedRefs: [9002] },
    ], '', 'codex-personal', 7);
    expect(lines).toHaveLength(7);
    // Clean tier keeps starter-first order, then landed, then flagged —
    // and a flagged+landed candidate lands in the flagged tier, the
    // strongest doubt winning the partition.
    const order = ['Clean starter work', 'Clean ordinary work', 'Landed ordinary work',
      'Flagged starter work', 'Flagged held work', 'Flagged unworkable work', 'Flagged landed work'];
    const positions = order.map(title => lines.findIndex(l => l.includes(title)));
    expect(positions.every((p, i) => p >= 0 && (i === 0 || p > positions[i - 1]!))).toBe(true);
    // Both emitted starter lines count as promoted — the mark still reached
    // the page inside its tier.
    expect(promoted).toBe(2);
    // Only flagged lines carry the vetting note, naming the marks to verify.
    expect(lines[0]).not.toContain('vetting marks');
    expect(lines[1]).not.toContain('vetting marks');
    expect(lines[2]).not.toContain('vetting marks');
    expect(lines[3]).toContain('tracker vetting marks (assigned on the tracker)');
    expect(lines[3]).toContain('verify the issue is still open, unowned and workable');
    expect(lines[4]).toContain('triage hold: needs-info');
    expect(lines[5]).toContain('not workable: wontfix');
    // A flagged+landed line carries both notes — the merged-PR evidence and
    // the vetting marks are independent doubts.
    expect(lines[6]).toContain('merged pull request #9002 referenced this issue');
    expect(lines[6]).toContain('conversation locked');
    // The bound applies after the flagged demotion: flagged supply fills
    // the page only once clean and landed candidates are exhausted.
    const bounded = planSupply([
      { title: 'Flagged work', source: 'GitHub issue #8', assigned: true },
      { title: 'First clean', source: 'GitHub issue #9' },
      { title: 'Second clean', source: 'GitHub issue #10' },
    ], '', 'codex-personal', 2);
    expect(bounded.lines).toHaveLength(2);
    expect(bounded.lines.some(l => l.includes('Flagged work'))).toBe(false);
    // Absent or negative-only fields flag nothing: a candidate with no
    // marks stays clean and unnoted, the same unknown-stays-unknown rule.
    const clean = planSupply([
      { title: 'No marks', source: 'GitHub issue #11' },
      { title: 'Negative marks', source: 'GitHub issue #12', assigned: false, locked: false, labels: ['agent-ready'] },
    ], '', 'codex-personal', 5);
    expect(clean.lines.join('\n')).not.toContain('vetting marks');
  });

  it('counts only leading-tier starters under promotedLeading', () => {
    // `promoted` keeps its emitted-lines meaning — every starter line the
    // page carried, landed and flagged tiers included — while
    // `promotedLeading` is the count the "suggested first" notice may
    // claim: only a starter that emitted from the unlanded, unflagged
    // tier actually leads the page.
    const { promoted, promotedLeading } = planSupply([
      { title: 'Landed starter work', source: 'GitHub issue #1', labels: ['good first issue'], landedRefs: [9001] },
      { title: 'Clean ordinary work', source: 'GitHub issue #2' },
      { title: 'Flagged starter work', source: 'GitHub issue #3', labels: ['good first issue'], assigned: true },
      { title: 'Clean starter work', source: 'GitHub issue #4', labels: ['good first issue'] },
    ], '', 'codex-personal', 4);
    // All three starter lines emitted — the mark reached the page inside
    // each tier — but only the clean one leads.
    expect(promoted).toBe(3);
    expect(promotedLeading).toBe(1);
    // A page whose marked candidates all demoted claims no first-place
    // ranking: landed and flagged starters emit last yet promotedLeading
    // stays zero.
    const demoted = planSupply([
      { title: 'Landed starter work', source: 'GitHub issue #5', labels: ['good first issue'], landedRefs: [9002] },
      { title: 'Flagged starter work', source: 'GitHub issue #6', labels: ['good first issue'], locked: true },
      { title: 'Clean ordinary work', source: 'GitHub issue #7' },
    ], '', 'codex-personal', 3);
    expect(demoted.promoted).toBe(2);
    expect(demoted.promotedLeading).toBe(0);
  });

  it('demotes tracker-flagged issue candidates and names them under flagged', async () => {
    const root = mkdtempSync(join(tmpdir(), 'supply-runs-'));
    try {
      mkdirSync(join(root, 'queue'), { recursive: true });
      writeFileSync(join(root, 'queue', 'router-queue.md'), '');
      const issueCandidate = (n: number, title: string, extra?: { assigned?: boolean; locked?: boolean; labels?: string[] }) => ({
        title, source: `GitHub issue #${n}`, dataClass: 'public' as const, ...extra,
        guidance: `Reference "Fixes #${n}" in the PR body so the issue closes on merge. See docs/CONTRIBUTE-WITH-AN-AGENT.md for the contribution flow.`,
      });
      const { code, report } = await runSupply({
        ...supplyDeps(root),
        // No checkout-local candidates: the five issue candidates alone
        // fill the page, so every flagged line emits with its note.
        readRoadmap: async () => [],
        readIssues: async () => [
          issueCandidate(8582, 'Assigned work', { assigned: true }),
          issueCandidate(8583, 'Clean ordinary work'),
          issueCandidate(8584, 'Held work', { labels: ['agent-ready', 'needs-triage'] }),
          issueCandidate(8585, 'Unworkable work', { labels: ['question'] }),
          issueCandidate(8586, 'Locked work', { locked: true }),
        ],
      });
      expect(code).toBe(0);
      // Every checked issue candidate's marks are named under flagged —
      // sorted by issue, in the contributor items' field vocabulary —
      // whether or not the page bound kept its line off the list.
      expect(report.flagged).toEqual([
        { issue: 8582, assigned: true },
        { issue: 8584, triageHold: ['needs-triage'] },
        { issue: 8585, notWorkable: ['question'] },
        { issue: 8586, locked: true },
      ]);
      // The flagged candidates demote behind the clean one: the clean line
      // emits first and every flagged line carries its verify-first note —
      // suggested, never dropped.
      const cleanAt = report.lines.findIndex(l => l.includes('Clean ordinary work'));
      expect(cleanAt).toBe(0);
      for (const title of ['Assigned work', 'Held work', 'Unworkable work', 'Locked work']) {
        const at = report.lines.findIndex(l => l.includes(title));
        expect(at).toBeGreaterThan(cleanAt);
        expect(report.lines[at]).toContain('tracker vetting marks');
        expect(report.lines[at]).toContain('verify the issue is still open, unowned and workable');
      }
      expect(report.lines.find(l => l.includes('Assigned work'))).toContain('assigned on the tracker');
      expect(report.lines.find(l => l.includes('Held work'))).toContain('triage hold: needs-triage');
      expect(report.lines.find(l => l.includes('Unworkable work'))).toContain('not workable: question');
      expect(report.lines.find(l => l.includes('Locked work'))).toContain('conversation locked');
      // The clean line carries no note.
      expect(report.lines[cleanAt]).not.toContain('vetting marks');
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('keeps an in-flight claim ahead of the flagged demotion and never double-names it', async () => {
    const root = mkdtempSync(join(tmpdir(), 'supply-runs-'));
    try {
      mkdirSync(join(root, 'queue'), { recursive: true });
      writeFileSync(join(root, 'queue', 'router-queue.md'), '');
      const { code, report } = await runSupply({
        ...supplyDeps(root),
        readIssues: async () => [
          { title: 'Claimed and assigned work', source: 'GitHub issue #8585', dataClass: 'public' as const, assigned: true,
            guidance: 'Reference "Fixes #8585" in the PR body so the issue closes on merge. See docs/CONTRIBUTE-WITH-AN-AGENT.md for the contribution flow.' },
          { title: 'Held work', source: 'GitHub issue #8586', dataClass: 'public' as const, labels: ['needs-info'],
            guidance: 'Reference "Fixes #8586" in the PR body so the issue closes on merge. See docs/CONTRIBUTE-WITH-AN-AGENT.md for the contribution flow.' },
        ],
        readPrRefs: async () => ({ scanned: 1, refs: new Map<number, readonly number[]>([[8585, [12001]]]) }),
      });
      expect(code).toBe(0);
      // The open-PR claim excludes the candidate before the flagged check
      // runs: it is named under inFlight only, never suggested and never
      // double-reported as flagged — claimed work is not open supply.
      expect(report.inFlight).toEqual([{ issue: 8585, prs: [12001] }]);
      expect(report.flagged).toEqual([{ issue: 8586, triageHold: ['needs-info'] }]);
      expect(report.lines.some(l => l.includes('Claimed and assigned work'))).toBe(false);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('prints the flagged demotion notice once in text mode', async () => {
    const root = mkdtempSync(join(tmpdir(), 'supply-runs-'));
    try {
      mkdirSync(join(root, 'queue'), { recursive: true });
      writeFileSync(join(root, 'queue', 'router-queue.md'), '');
      const out: string[] = [];
      vi.spyOn(console, 'log').mockImplementation((s: string) => { out.push(s); });
      expect(await cmdFleetSupplyWork(['--lane', 'codex-personal', '--n', '5'], {
        ...supplyDeps(root),
        readIssues: async () => [
          { title: 'Assigned work', source: 'GitHub issue #8582', dataClass: 'public' as const, assigned: true,
            guidance: 'Reference "Fixes #8582" in the PR body so the issue closes on merge. See docs/CONTRIBUTE-WITH-AN-AGENT.md for the contribution flow.' },
          { title: 'Unworkable work', source: 'GitHub issue #8583', dataClass: 'public' as const, labels: ['wontfix'],
            guidance: 'Reference "Fixes #8583" in the PR body so the issue closes on merge. See docs/CONTRIBUTE-WITH-AN-AGENT.md for the contribution flow.' },
        ],
      })).toBe(0);
      const text = out.join('\n');
      // The flagged candidate's own line carries the verify-first note
      // naming the marks — the instruction reaches the worker in-band.
      expect(text).toContain('tracker vetting marks (assigned on the tracker)');
      expect(text).toContain('not workable: wontfix');
      // The demotion is named once, like the other vetting notices, with
      // each issue's marks spelled out.
      expect(text.match(/Tracker-flagged supply ranks last/g)).toHaveLength(1);
      expect(text).toContain('issue #8582 (assigned on the tracker)');
      expect(text).toContain('issue #8583 (not workable: wontfix)');
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('marks GitHub scans flagged incomplete as partial sources in lane mode', async () => {
    const root = mkdtempSync(join(tmpdir(), 'supply-runs-'));
    try {
      mkdirSync(join(root, 'queue'), { recursive: true });
      writeFileSync(join(root, 'queue', 'router-queue.md'), '');
      const { code, report } = await runSupply({
        ...supplyDeps(root),
        readIssues: async (scan?: { incomplete?: { value: boolean } }) => {
          if (scan?.incomplete !== undefined) scan.incomplete.value = true;
          return [];
        },
        readPrRefs: async (scan?: { incomplete?: { value: boolean } }) => {
          if (scan?.incomplete !== undefined) scan.incomplete.value = true;
          return { scanned: 2, refs: new Map<number, readonly number[]>() };
        },
      });
      expect(code).toBe(0);
      // GitHub's incomplete_results flag means the returned rows are real but
      // the matching set is larger: the sources stay ok — the scans did read —
      // and carry partial so counts and in-flight exclusions read as lower
      // bounds, never proof of coverage.
      expect(report.sources.issues).toEqual({ status: 'ok', count: 0, partial: true });
      expect(report.sources.prs).toEqual({ status: 'ok', count: 2, partial: true });
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('carries the tracker open-PR total onto the lane-mode prs source', async () => {
    const root = mkdtempSync(join(tmpdir(), 'supply-runs-'));
    try {
      mkdirSync(join(root, 'queue'), { recursive: true });
      writeFileSync(join(root, 'queue', 'router-queue.md'), '');
      const { code, report } = await runSupply({
        ...supplyDeps(root),
        // The same latch --contributor's PR scan carries: a READY-line
        // suggestion drops in-flight candidates on this scan's claims, so
        // its coverage reads "57 of 340 open" — how much of the open-PR set
        // the exclusion could see — not a bare scanned count.
        readPrRefs: async (scan?: { total?: { value: number | null } }) => {
          if (scan?.total !== undefined) scan.total.value = 340;
          return { scanned: 57, refs: new Map<number, readonly number[]>() };
        },
      });
      expect(code).toBe(0);
      expect(report.sources.prs).toEqual({ status: 'ok', count: 57, total: 340 });
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  describe('readIssues gh fallback', () => {
    const starterIssue = (n: number) => ({ title: `Starter ${n}`, number: n, labels: [{ name: 'good first issue' }] });
    // The issue-search endpoint wraps each page in { total_count, items }.
    const page = (items: unknown[]) => ({ total_count: items.length, incomplete_results: false, items });
    const jsonResponse = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
    const failingFetch = () => vi.fn(async () => new Response('rate limited', { status: 403 }));
    const GH_PAGE_1 = 'search/issues?q=repo%3Aashlrai%2Fphantom%20is%3Aissue%20is%3Aopen&per_page=100&page=1';

    it('serves the scan through gh api when the anonymous read is rate-limited', async () => {
      const ghCalls: string[] = [];
      const issues = await readIssues({
        fetchImpl: failingFetch() as unknown as typeof fetch,
        ghApi: async (endpoint: string) => { ghCalls.push(endpoint); return JSON.stringify(page([starterIssue(7)])); },
      });
      expect(issues).toEqual([{
        title: 'Starter 7', source: 'GitHub issue #7', dataClass: 'public',
        labels: ['good first issue'],
        guidance: 'Reference "Fixes #7" in the PR body so the issue closes on merge. See docs/CONTRIBUTE-WITH-AN-AGENT.md for the contribution flow.',
      }]);
      expect(ghCalls).toHaveLength(1);
      expect(ghCalls[0]).toBe(GH_PAGE_1);
    });

    it('never calls gh while the anonymous read keeps working', async () => {
      const ghApi = vi.fn(async () => { throw new Error('gh must not run'); });
      const issues = await readIssues({
        fetchImpl: (async () => jsonResponse(page([starterIssue(3)]))) as unknown as typeof fetch,
        ghApi,
      });
      expect(issues).toEqual([{
        title: 'Starter 3', source: 'GitHub issue #3', dataClass: 'public',
        labels: ['good first issue'],
        guidance: 'Reference "Fixes #3" in the PR body so the issue closes on merge. See docs/CONTRIBUTE-WITH-AN-AGENT.md for the contribution flow.',
      }]);
      expect(ghApi).not.toHaveBeenCalled();
    });

    it('latches onto gh after the first anonymous failure instead of retrying fetch per page', async () => {
      const fetchImpl = vi.fn()
        .mockResolvedValueOnce(jsonResponse(page(Array.from({ length: 100 }, (_, i) => starterIssue(i + 1)))))
        .mockResolvedValue(new Response('rate limited', { status: 403 }));
      const ghCalls: string[] = [];
      const issues = await readIssues({
        fetchImpl: fetchImpl as unknown as typeof fetch,
        ghApi: async (endpoint: string) => { ghCalls.push(endpoint); return JSON.stringify(page([starterIssue(500)])); },
      });
      // Page 1 anonymous (100 rows, full page), page 2 anonymous 403 then gh (1 row, short page stops the scan).
      expect(issues).toHaveLength(101);
      expect(fetchImpl).toHaveBeenCalledTimes(2);
      expect(ghCalls).toEqual(['search/issues?q=repo%3Aashlrai%2Fphantom%20is%3Aissue%20is%3Aopen&per_page=100&page=2']);
    });

    it('keeps paging through gh when every anonymous page is refused', async () => {
      const ghCalls: string[] = [];
      const issues = await readIssues({
        fetchImpl: failingFetch() as unknown as typeof fetch,
        ghApi: async (endpoint: string) => {
          ghCalls.push(endpoint);
          const pageNo = Number(/[?&]page=(\d+)/.exec(endpoint)![1]);
          return JSON.stringify(page(pageNo === 1
            ? Array.from({ length: 100 }, (_, i) => starterIssue(i + 1))
            : [starterIssue(200)]));
        },
      });
      expect(issues).toHaveLength(101);
      expect(ghCalls).toHaveLength(2);
      expect(ghCalls[1]).toContain('page=2');
    });

    it('propagates the failure when gh is absent or signed out too', async () => {
      await expect(readIssues({
        fetchImpl: failingFetch() as unknown as typeof fetch,
        ghApi: async () => { throw new Error('gh: not logged in'); },
      })).rejects.toThrow('gh: not logged in');
    });

    it('rejects a payload without an items array as an invalid issues response', async () => {
      await expect(readIssues({
        fetchImpl: failingFetch() as unknown as typeof fetch,
        ghApi: async () => JSON.stringify({ message: 'Not Found' }),
      })).rejects.toThrow('Invalid issues response');
    });

    it('falls back to gh on a malformed anonymous body as well as on HTTP errors', async () => {
      const issues = await readIssues({
        fetchImpl: (async () => jsonResponse({ message: 'bad' })) as unknown as typeof fetch,
        ghApi: async () => JSON.stringify(page([starterIssue(9)])),
      });
      expect(issues).toEqual([{
        title: 'Starter 9', source: 'GitHub issue #9', dataClass: 'public',
        labels: ['good first issue'],
        guidance: 'Reference "Fixes #9" in the PR body so the issue closes on merge. See docs/CONTRIBUTE-WITH-AN-AGENT.md for the contribution flow.',
      }]);
    });

    it('carries the issue row\'s activity triple onto the candidate, dropping malformed values field-by-field', async () => {
      const issues = await readIssues({
        fetchImpl: (async () => jsonResponse(page([
          { ...starterIssue(7), created_at: '2026-11-24T10:00:00Z', updated_at: '2026-11-30T12:34:56Z', comments: 3 },
          // Each malformed value drops only its own field: 'not a date' and
          // the zone-less '2026-12-01' fail the ISO wire shape, -1 is not a
          // count, and a missing row carries nothing at all.
          { ...starterIssue(8), created_at: 'not a date', updated_at: '2026-12-01', comments: -1 },
          { ...starterIssue(9), comments: 1.5 },
        ]))) as unknown as typeof fetch,
      });
      expect(issues[0]).toMatchObject({
        createdAt: '2026-11-24T10:00:00Z', updatedAt: '2026-11-30T12:34:56Z', commentCount: 3,
      });
      for (const field of ['createdAt', 'updatedAt', 'commentCount']) {
        expect(issues[1]).not.toHaveProperty(field);
        expect(issues[2]).not.toHaveProperty(field);
      }
    });

    it('carries the issue row\'s assignment verdict onto the candidate as a boolean, never the identities', async () => {
      const issues = await readIssues({
        fetchImpl: (async () => jsonResponse(page([
          // A non-empty assignees array is the authoritative positive read.
          { ...starterIssue(7), assignees: [{ login: 'someone' }], assignee: null },
          // An empty array is authoritative unassigned — the legacy
          // assignee object is not consulted beside it.
          { ...starterIssue(8), assignees: [], assignee: { login: 'ghost' } },
          // With no assignees array at all the legacy single-assignee
          // object still answers: an object means assigned, null does not.
          { ...starterIssue(9), assignee: { login: 'legacy' } },
          { ...starterIssue(10), assignee: null },
          // A missing field is not proof of "unassigned" — it simply
          // carries no mark, same drop-never-guess rule as the activity
          // triple. Malformed shapes read the same way.
          starterIssue(11),
          { ...starterIssue(12), assignees: 'not-an-array', assignee: 'not-an-object' },
        ]))) as unknown as typeof fetch,
      });
      expect(issues.map(i => i.assigned)).toEqual([true, undefined, true, undefined, undefined, undefined]);
      // The mark is a boolean: no tracker handle ever reaches the candidate.
      expect(JSON.stringify(issues)).not.toContain('someone');
      expect(JSON.stringify(issues)).not.toContain('legacy');
    });

    it('carries the issue row\'s lock verdict onto the candidate as a boolean', async () => {
      const issues = await readIssues({
        fetchImpl: (async () => jsonResponse(page([
          // A literal true is the only positive read: commenting is
          // disabled on the issue, so picked work cannot ask questions
          // there — the caveat the contributor item carries.
          { ...starterIssue(7), locked: true },
          // False, a missing field and a non-boolean spelling all carry no
          // mark — the same drop-never-guess rule the assignment verdict
          // follows; "unlocked" is never asserted, only the positive mark.
          { ...starterIssue(8), locked: false },
          starterIssue(9),
          { ...starterIssue(10), locked: 'yes' },
        ]))) as unknown as typeof fetch,
      });
      expect(issues.map(i => i.locked)).toEqual([true, undefined, undefined, undefined]);
    });

    it('carries the issue row\'s author association onto the candidate, dropping undocumented spellings', async () => {
      const issues = await readIssues({
        fetchImpl: (async () => jsonResponse(page([
          { ...starterIssue(7), author_association: 'OWNER' },
          { ...starterIssue(8), author_association: 'FIRST_TIME_CONTRIBUTOR' },
          // Only GitHub's documented vocabulary survives: an unrecognized
          // spelling and a missing field both carry no association rather
          // than emitting unvalidated tracker text — the same
          // drop-never-guess rule the activity triple follows.
          { ...starterIssue(9), author_association: 'not-a-value' },
          starterIssue(10),
        ]))) as unknown as typeof fetch,
      });
      expect(issues.map(i => i.authorAssociation)).toEqual(['OWNER', 'FIRST_TIME_CONTRIBUTOR', undefined, undefined]);
    });

    it('carries the issue row\'s reaction total onto the candidate, dropping malformed values', async () => {
      const issues = await readIssues({
        fetchImpl: (async () => jsonResponse(page([
          { ...starterIssue(7), reactions: { total_count: 12, '+1': 9, heart: 3 } },
          // Only a non-negative safe-integer total_count survives: a
          // non-numeric total, a non-object reactions value, a negative
          // count and a missing field all carry no count rather than a
          // guessed one — the same drop-never-guess rule the activity
          // triple follows. A verified zero is real data and stays.
          { ...starterIssue(8), reactions: { total_count: 'many' } },
          { ...starterIssue(9), reactions: 'not-an-object' },
          { ...starterIssue(10), reactions: { total_count: -1 } },
          { ...starterIssue(11), reactions: { total_count: 0 } },
          starterIssue(12),
        ]))) as unknown as typeof fetch,
      });
      expect(issues.map(i => i.reactionCount)).toEqual([12, undefined, undefined, undefined, 0, undefined]);
    });

    it('carries the issue row\'s body opening onto the candidate as a bounded excerpt', async () => {
      const issues = await readIssues({
        fetchImpl: (async () => jsonResponse(page([
          // Whitespace flattens to one line and control characters strip,
          // the same clean() every emitted field passes.
          { ...starterIssue(7), body: 'First line.\n\nSecond   paragraph\twith\ttabs.' },
          // A body past the bound cuts at 280 code points with an ellipsis
          // marking the truncation — the issue URL still carries the rest.
          { ...starterIssue(8), body: `open ${'x'.repeat(400)}` },
          // An exactly-at-bound body emits verbatim, no ellipsis.
          { ...starterIssue(9), body: 'y'.repeat(280) },
          // Empty, whitespace-only, missing and non-string bodies carry no
          // excerpt — absent stays absent, never a guessed "".
          { ...starterIssue(10), body: '   \n\t  ' },
          { ...starterIssue(11), body: '' },
          { ...starterIssue(12), body: null },
          { ...starterIssue(13), body: 42 },
          starterIssue(14),
        ]))) as unknown as typeof fetch,
      });
      expect(issues[0]!.excerpt).toBe('First line. Second paragraph with tabs.');
      expect(issues[1]!.excerpt).toBe(`open ${'x'.repeat(275)}…`);
      expect(issues[1]!.excerpt).toHaveLength(281);
      expect(issues[2]!.excerpt).toBe('y'.repeat(280));
      for (const i of [3, 4, 5, 6, 7]) expect(issues[i]).not.toHaveProperty('excerpt');
    });

    it('bounds the excerpt in code points, never splitting a surrogate pair', async () => {
      const issues = await readIssues({
        fetchImpl: (async () => jsonResponse(page([
          // 279 ASCII chars then an emoji: the emoji is one code point, so
          // the 281st slot holds it whole rather than a lone surrogate.
          { ...starterIssue(7), body: `${'a'.repeat(279)}🚀tail` },
        ]))) as unknown as typeof fetch,
      });
      expect(issues[0]!.excerpt).toBe(`${'a'.repeat(279)}🚀…`);
    });

    it('sets the incomplete latch on a flagged page while still returning its rows', async () => {
      const incomplete = { value: false };
      const issues = await readIssues({
        fetchImpl: (async () => jsonResponse({ total_count: 1, incomplete_results: true, items: [starterIssue(7)] })) as unknown as typeof fetch,
        incomplete,
      });
      // GitHub's flag means the matching set is larger than what came back:
      // the rows are real, the coverage is a lower bound — the latch carries
      // that to the report while the scan still returns what it found.
      expect(incomplete.value).toBe(true);
      expect(issues).toHaveLength(1);
    });

    it('sets the latch on a gh-served flagged page and on any one flagged page of a multi-page scan', async () => {
      const viaGh = { value: false };
      await readIssues({
        fetchImpl: failingFetch() as unknown as typeof fetch,
        ghApi: async () => JSON.stringify({ total_count: 1, incomplete_results: true, items: [starterIssue(7)] }),
        incomplete: viaGh,
      });
      expect(viaGh.value).toBe(true);
      // The flag rides each page: a complete first page does not clear a
      // flagged second one — one flagged page makes the whole scan partial.
      const paged = { value: false };
      const fetchImpl = vi.fn()
        .mockResolvedValueOnce(jsonResponse(page(Array.from({ length: 100 }, (_, i) => starterIssue(i + 1)))))
        .mockResolvedValueOnce(jsonResponse({ total_count: 101, incomplete_results: true, items: [starterIssue(500)] }));
      const issues = await readIssues({ fetchImpl: fetchImpl as unknown as typeof fetch, incomplete: paged });
      expect(paged.value).toBe(true);
      expect(issues).toHaveLength(101);
    });

    it('leaves the latch unset on complete pages and rejects a non-boolean flag', async () => {
      const incomplete = { value: false };
      await readIssues({
        fetchImpl: (async () => jsonResponse(page([starterIssue(3)]))) as unknown as typeof fetch,
        incomplete,
      });
      expect(incomplete.value).toBe(false);
      // The flag is part of the search envelope: a non-boolean value is not
      // a search response — it must not silently read as "complete", the
      // same strictness fleet-truth's merge search applies.
      await expect(readIssues({
        fetchImpl: failingFetch() as unknown as typeof fetch,
        ghApi: async () => JSON.stringify({ total_count: 0, incomplete_results: 'yes', items: [] }),
      })).rejects.toThrow('Invalid issues response');
    });

    it('sets the total latch to the tracker-reported total_count, not the rows kept', async () => {
      const total = { value: null as number | null };
      const issues = await readIssues({
        // The query matches every open issue; the supply filter keeps only
        // the labeled one, so count (1) and the reported total (847) answer
        // different questions — the funnel the report surfaces.
        fetchImpl: (async () => jsonResponse({
          total_count: 847, incomplete_results: false,
          items: [starterIssue(7), { title: 'Plain bug', number: 8, labels: [] }],
        })) as unknown as typeof fetch,
        total,
      });
      expect(total.value).toBe(847);
      expect(issues).toHaveLength(1);
    });

    it('keeps the same reported total across pages and through the gh fallback', async () => {
      const paged = { value: null as number | null };
      const fetchImpl = vi.fn()
        .mockResolvedValueOnce(jsonResponse({ total_count: 250, incomplete_results: false, items: Array.from({ length: 100 }, (_, i) => starterIssue(i + 1)) }))
        .mockResolvedValueOnce(jsonResponse({ total_count: 250, incomplete_results: false, items: Array.from({ length: 100 }, (_, i) => starterIssue(i + 101)) }))
        .mockResolvedValueOnce(jsonResponse({ total_count: 250, incomplete_results: false, items: Array.from({ length: 50 }, (_, i) => starterIssue(i + 201)) }));
      await readIssues({ fetchImpl: fetchImpl as unknown as typeof fetch, total: paged });
      expect(paged.value).toBe(250);
      // A gh-served page reports the same field — whichever transport answered,
      // the latch carries the tracker's total.
      const viaGh = { value: null as number | null };
      await readIssues({
        fetchImpl: failingFetch() as unknown as typeof fetch,
        ghApi: async () => JSON.stringify({ total_count: 42, incomplete_results: false, items: [starterIssue(7)] }),
        total: viaGh,
      });
      expect(viaGh.value).toBe(42);
    });

    it('leaves the total latch unset when total_count is missing or malformed, without failing the scan', async () => {
      for (const body of [
        { incomplete_results: false, items: [starterIssue(3)] },
        { total_count: 'many', incomplete_results: false, items: [starterIssue(3)] },
        { total_count: -1, incomplete_results: false, items: [starterIssue(3)] },
        { total_count: 1.5, incomplete_results: false, items: [starterIssue(3)] },
      ]) {
        const total = { value: null as number | null };
        const issues = await readIssues({
          fetchImpl: (async () => jsonResponse(body)) as unknown as typeof fetch,
          total,
        });
        // total_count is report metadata, not scan input: an unusable value
        // drops the field — the rows still read, the latch stays unset.
        expect(total.value).toBeNull();
        expect(issues).toHaveLength(1);
      }
    });
  });

  describe('probeGhPresence', () => {
    type Run = NonNullable<Parameters<typeof probeGhPresence>[0]>;
    const fakeRun = (result: unknown) => (() => result) as unknown as Run;
    const enoent = { error: Object.assign(new Error('spawn gh ENOENT'), { code: 'ENOENT' }), status: null };
    const eperm = { error: Object.assign(new Error('spawn gh EPERM'), { code: 'EPERM' }), status: null };

    it('reads ok when gh answers --version, unknown when it runs but fails', () => {
      expect(probeGhPresence(fakeRun({ error: undefined, status: 0 }))).toBe('ok');
      // A nonzero exit or a killed probe is a check that could not complete,
      // never a verdict either way.
      expect(probeGhPresence(fakeRun({ error: undefined, status: 1 }))).toBe('unknown');
      expect(probeGhPresence(fakeRun({ error: undefined, status: null }))).toBe('unknown');
    });

    it('claims absent only after PATH and the allowlisted installs both miss', () => {
      // ENOENT means PATH found no gh; the allowlist gets the same
      // executable-file check the node probes pay before 'absent' is claimed,
      // so a PATH-stripped session does not misreport an installed gh.
      expect(probeGhPresence(fakeRun(enoent), { executable: () => false })).toBe('absent');
      expect(probeGhPresence(fakeRun(enoent), { executable: () => true })).toBe('ok');
    });

    it('reads unknown on a non-ENOENT spawn failure or a throwing probe', () => {
      expect(probeGhPresence(fakeRun(eperm), { executable: () => false })).toBe('unknown');
      expect(probeGhPresence((() => { throw new Error('boom'); }) as unknown as Run, { executable: () => false })).toBe('unknown');
    });
  });

  describe('readOpenPrIssueRefs', () => {
    const pr = (n: number, over: Record<string, unknown> = {}) => ({
      number: n, title: `PR ${n}`, body: '', pull_request: { url: 'x' }, ...over,
    });
    const page = (items: unknown[]) => ({ total_count: items.length, incomplete_results: false, items });
    const jsonResponse = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
    const failingFetch = () => vi.fn(async () => new Response('rate limited', { status: 403 }));

    it('collects closing references from PR titles and bodies, never mentions', async () => {
      const { scanned, refs } = await readOpenPrIssueRefs({
        fetchImpl: (async () => jsonResponse(page([
          pr(101, { body: 'Fixes #7\n\nAlso closes #8 and resolves #9.' }),
          pr(102, { title: 'Resolve ashlrai/phantom#10' }),
          pr(103, { body: 'Mentions #11 without a keyword; fixes other/repo#12 belongs elsewhere' }),
          pr(104, { body: 'prefixes #13 and suffixes #14 are not keywords' }),
        ]))) as unknown as typeof fetch,
      });
      expect(scanned).toBe(4);
      expect(refs.get(7)).toEqual([101]);
      expect(refs.get(8)).toEqual([101]);
      expect(refs.get(9)).toEqual([101]);
      expect(refs.get(10)).toEqual([102]);
      // A bare #N mention, another repo's #N and keyword substrings claim nothing.
      for (const issue of [11, 12, 13, 14]) expect(refs.get(issue)).toBeUndefined();
    });

    it('reads the colon separator and the issue-URL spelling of a closing reference', async () => {
      const { refs } = await readOpenPrIssueRefs({
        fetchImpl: (async () => jsonResponse(page([
          pr(101, { body: 'Closes: #7' }),
          pr(102, { title: 'FIXES: ashlrai/phantom#8' }),
          pr(103, { body: 'Resolves https://github.com/ashlrai/phantom/issues/9' }),
          pr(104, { body: 'Fixes github.com/ashlrai/phantom/issues/10' }),
          pr(105, { body: 'Fixes http://github.com/ashlrai/phantom/issues/11' }),
          pr(106, { body: 'Fixes #7' }),
        ]))) as unknown as typeof fetch,
      });
      // Every spelling lands on the same issue-number map, so #7 merges the
      // colon-form PR with the plain-form one exactly like same-spelling refs do.
      expect(refs.get(7)).toEqual([101, 106]);
      expect(refs.get(8)).toEqual([102]);
      expect(refs.get(9)).toEqual([103]);
      expect(refs.get(10)).toEqual([104]);
      expect(refs.get(11)).toEqual([105]);
    });

    it("never claims another repo's issue URL, a pull URL, or a keyword-less URL mention", async () => {
      const { refs } = await readOpenPrIssueRefs({
        fetchImpl: (async () => jsonResponse(page([
          pr(101, { body: 'Fixes https://github.com/other/repo/issues/7' }),
          pr(102, { body: 'Fixes https://github.com/ashlrai/phantom/pull/8' }),
          pr(103, { body: 'See https://github.com/ashlrai/phantom/issues/9 for context' }),
          pr(104, { body: 'Fixes https://github.com/ashlrai/phantom/issues/' }),
          pr(105, { body: 'prefixes https://github.com/ashlrai/phantom/issues/10 are not keywords' }),
          pr(106, { body: 'Fixes https://mygithub.com/ashlrai/phantom/issues/11' }),
        ]))) as unknown as typeof fetch,
      });
      for (const issue of [7, 8, 9, 10, 11]) expect(refs.get(issue)).toBeUndefined();
    });

    it('merges refs across PRs, dedupes repeats and sorts the PR numbers', async () => {
      const { refs } = await readOpenPrIssueRefs({
        fetchImpl: (async () => jsonResponse(page([
          pr(102, { body: 'Fixes #7' }),
          pr(101, { body: 'Closes #7 and fixes #7 again' }),
          pr(103, { body: 'Fixes #8' }),
        ]))) as unknown as typeof fetch,
      });
      expect(refs.get(7)).toEqual([101, 102]);
      expect(refs.get(8)).toEqual([103]);
    });

    it('skips rows that are not pull requests or lack a numeric number', async () => {
      const { scanned, refs } = await readOpenPrIssueRefs({
        fetchImpl: (async () => jsonResponse(page([
          { number: 50, title: 'Fixes #7', body: '' },                    // no pull_request marker
          pr(51, { number: 'fifty' }),                                   // non-numeric number
          pr(52, { pull_request: null }),                                // null marker
          pr(101, { body: 'Fixes #7' }),
        ]))) as unknown as typeof fetch,
      });
      expect(scanned).toBe(1);
      expect(refs.get(7)).toEqual([101]);
    });

    it('serves the scan through gh api when the anonymous read is rate-limited', async () => {
      const ghCalls: string[] = [];
      const { scanned, refs } = await readOpenPrIssueRefs({
        fetchImpl: failingFetch() as unknown as typeof fetch,
        ghApi: async (endpoint: string) => {
          ghCalls.push(endpoint);
          return JSON.stringify(page([pr(101, { body: 'Fixes #7' })]));
        },
      });
      expect(scanned).toBe(1);
      expect(refs.get(7)).toEqual([101]);
      expect(ghCalls).toHaveLength(1);
      expect(ghCalls[0]).toBe('search/issues?q=repo%3Aashlrai%2Fphantom%20is%3Apr%20is%3Aopen&per_page=100&page=1');
    });

    it('propagates the failure when gh is absent or signed out too', async () => {
      await expect(readOpenPrIssueRefs({
        fetchImpl: failingFetch() as unknown as typeof fetch,
        ghApi: async () => { throw new Error('gh: not logged in'); },
      })).rejects.toThrow('gh: not logged in');
    });

    it('rejects a payload without an items array', async () => {
      await expect(readOpenPrIssueRefs({
        fetchImpl: failingFetch() as unknown as typeof fetch,
        ghApi: async () => JSON.stringify({ message: 'Not Found' }),
      })).rejects.toThrow('Invalid issues response');
    });

    it('throws when open PRs exceed the ten-page scan bound', async () => {
      const fullPage = Array.from({ length: 100 }, (_, i) => pr(i + 1));
      await expect(readOpenPrIssueRefs({
        fetchImpl: failingFetch() as unknown as typeof fetch,
        ghApi: async () => JSON.stringify(page(fullPage)),
      })).rejects.toThrow('exceeded its page limit');
    });

    it('sets the incomplete latch on a flagged page while still scanning its rows', async () => {
      const incomplete = { value: false };
      const { scanned, refs } = await readOpenPrIssueRefs({
        fetchImpl: (async () => jsonResponse({ total_count: 1, incomplete_results: true, items: [pr(101, { body: 'Fixes #7' })] })) as unknown as typeof fetch,
        incomplete,
      });
      // The flagged rows are real claims — the scan keeps them and the
      // latch tells the report the claim set may be larger than scanned.
      expect(incomplete.value).toBe(true);
      expect(scanned).toBe(1);
      expect(refs.get(7)).toEqual([101]);
    });

    it('sets the total latch to the tracker-reported open-PR total_count', async () => {
      const total = { value: null as number | null };
      // total_count counts every open PR the query matched, not only the
      // rows scanned kept: a partial page or skipped malformed rows still
      // leave the tracker's own count on the latch for sources.prs.total.
      const { scanned } = await readOpenPrIssueRefs({
        fetchImpl: (async () => jsonResponse({
          total_count: 340, incomplete_results: true,
          items: [pr(101, { body: 'Fixes #7' }), { number: 'bad' }, { title: 'no marker' }],
        })) as unknown as typeof fetch,
        total,
      });
      expect(total.value).toBe(340);
      expect(scanned).toBe(1);
    });

    it('leaves the total latch unset when total_count is missing or malformed', async () => {
      for (const body of [
        { incomplete_results: false, items: [pr(1)] },
        { total_count: 'many', incomplete_results: false, items: [pr(1)] },
        { total_count: -2, incomplete_results: false, items: [pr(1)] },
      ]) {
        const total = { value: null as number | null };
        await readOpenPrIssueRefs({
          fetchImpl: (async () => jsonResponse(body)) as unknown as typeof fetch,
          total,
        });
        expect(total.value).toBeNull();
      }
    });

    it('reports each claimed issue\'s freshest claiming-PR update as claimActivity', async () => {
      const { refs, claimActivity } = await readOpenPrIssueRefs({
        fetchImpl: (async () => jsonResponse(page([
          // 09:00-05:00 is 14:00Z — later than 10:00Z despite sorting earlier
          // as a string, so the max must compare instants, not spellings.
          pr(101, { body: 'Fixes #7', updated_at: '2026-11-20T10:00:00Z' }),
          pr(102, { body: 'Closes #7', updated_at: '2026-11-20T09:00:00-05:00' }),
          pr(103, { body: 'Fixes #8', updated_at: '2026-11-05T10:00:00+02:00' }),
          // A malformed timestamp drops the freshness read but never the claim.
          pr(104, { body: 'Fixes #9', updated_at: 'last tuesday' }),
          pr(105, { body: 'Fixes #10' }),
        ]))) as unknown as typeof fetch,
      });
      expect(refs.get(7)).toEqual([101, 102]);
      expect(claimActivity?.get(7)).toBe('2026-11-20T09:00:00-05:00');
      expect(claimActivity?.get(8)).toBe('2026-11-05T10:00:00+02:00');
      // Issues whose claims reported no valid timestamp carry no entry — an
      // absent read is unknown, never a guessed date.
      expect(claimActivity?.get(9)).toBeUndefined();
      expect(claimActivity?.get(10)).toBeUndefined();
    });

    it('supplyIssueNumber reads only the GitHub issue ref spelling', () => {
      expect(supplyIssueNumber('GitHub issue #42')).toBe(42);
      expect(supplyIssueNumber('ROADMAP.md:7')).toBeNull();
      expect(supplyIssueNumber('src/a.ts:9')).toBeNull();
      expect(supplyIssueNumber('GitHub issue #')).toBeNull();
    });
  });

  describe('readIssueMergedRefs', () => {
    const jsonResponse = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
    const failingFetch = () => vi.fn(async () => new Response('rate limited', { status: 403 }));
    // A cross-referenced event's source is the referencing subject; only a
    // pull_request with a merged_at stamp is landed work.
    const mergedPrRef = (pr: number) => ({
      event: 'cross-referenced',
      source: { issue: { number: pr, state: 'closed', pull_request: { merged_at: '2026-11-24T10:43:08Z' } } },
    });
    const unmergedPrRef = (pr: number) => ({
      event: 'cross-referenced',
      source: { issue: { number: pr, state: 'closed', pull_request: { merged_at: null } } },
    });
    const openPrRef = (pr: number) => ({
      event: 'cross-referenced',
      source: { issue: { number: pr, state: 'open', pull_request: { merged_at: null } } },
    });
    const issueRef = (n: number) => ({
      event: 'cross-referenced',
      source: { issue: { number: n, state: 'open' } },
    });

    it('collects merged PR references and reports closed-unmerged attempts separately', async () => {
      const refs = await readIssueMergedRefs(8581, {
        fetchImpl: (async () => jsonResponse([
          mergedPrRef(8634),
          mergedPrRef(8634),
          unmergedPrRef(8587),
          openPrRef(8700),
          issueRef(9000),
          { event: 'labeled', label: { name: 'good first issue' } },
          { event: 'cross-referenced', source: { commit: { sha: 'abc' } } },
          { event: 'cross-referenced' },
          'noise',
          null,
        ])) as unknown as typeof fetch,
      });
      // The merged set keeps only landed work; the closed-unmerged attempt is
      // reported beside it, never folded in — and the open PR's passing
      // mention and the issue-to-issue source stay out of both.
      expect(refs).toEqual({ refs: [8634], truncated: false, unmerged: [8587] });
    });

    it('dedupes and sorts merged PR numbers across events', async () => {
      const refs = await readIssueMergedRefs(7, {
        fetchImpl: (async () => jsonResponse([
          mergedPrRef(102), mergedPrRef(101), mergedPrRef(102),
        ])) as unknown as typeof fetch,
      });
      expect(refs).toEqual({ refs: [101, 102], truncated: false });
    });

    it('returns an empty list, not null, for a readable timeline with no merged refs', async () => {
      const refs = await readIssueMergedRefs(8583, {
        fetchImpl: (async () => jsonResponse([issueRef(1), { event: 'commented' }])) as unknown as typeof fetch,
      });
      expect(refs).toEqual({ refs: [], truncated: false });
    });

    it('serves the read through gh api when the anonymous read is rate-limited', async () => {
      const ghCalls: string[] = [];
      const refs = await readIssueMergedRefs(8582, {
        fetchImpl: failingFetch() as unknown as typeof fetch,
        ghApi: async (endpoint: string) => {
          ghCalls.push(endpoint);
          return JSON.stringify([mergedPrRef(8634)]);
        },
      });
      expect(refs).toEqual({ refs: [8634], truncated: false });
      expect(ghCalls).toEqual(['repos/ashlrai/phantom/issues/8582/timeline?per_page=100&page=1']);
    });

    it('never calls gh while the anonymous read keeps working', async () => {
      const ghApi = vi.fn(async () => { throw new Error('gh must not run'); });
      const refs = await readIssueMergedRefs(9, {
        fetchImpl: (async () => jsonResponse([mergedPrRef(55)])) as unknown as typeof fetch,
        ghApi,
      });
      expect(refs).toEqual({ refs: [55], truncated: false });
      expect(ghApi).not.toHaveBeenCalled();
    });

    it('returns null when both transports fail — unknown stays unknown', async () => {
      await expect(readIssueMergedRefs(1, {
        fetchImpl: failingFetch() as unknown as typeof fetch,
        ghApi: async () => { throw new Error('gh: not logged in'); },
      })).resolves.toBeNull();
    });

    it('returns null on a non-array payload from either transport', async () => {
      await expect(readIssueMergedRefs(1, {
        fetchImpl: failingFetch() as unknown as typeof fetch,
        ghApi: async () => JSON.stringify({ message: 'Not Found' }),
      })).resolves.toBeNull();
      await expect(readIssueMergedRefs(1, {
        fetchImpl: (async () => jsonResponse({ message: 'bad' })) as unknown as typeof fetch,
        ghApi: async () => { throw new Error('unreachable'); },
      })).resolves.toBeNull();
    });

    it('keeps paging while a timeline page comes back full', async () => {
      const ghCalls: string[] = [];
      const fullPage = Array.from({ length: 100 }, () => ({ event: 'labeled' }));
      const refs = await readIssueMergedRefs(4, {
        fetchImpl: failingFetch() as unknown as typeof fetch,
        ghApi: async (endpoint: string) => {
          ghCalls.push(endpoint);
          const pageNo = Number(/[?&]page=(\d+)/.exec(endpoint)![1]);
          return JSON.stringify(pageNo === 1 ? fullPage : [mergedPrRef(77)]);
        },
      });
      expect(refs).toEqual({ refs: [77], truncated: false });
      expect(ghCalls).toHaveLength(2);
      expect(ghCalls[1]).toContain('page=2');
    });

    it('stops at the page bound and flags the found refs truncated, never complete', async () => {
      // Five full pages mean later pages were never read: the walk reports
      // what it found as a lower bound — truncated — so the caller keeps the
      // issue's landed-work verdict open instead of reading it clean.
      const fullPage = Array.from({ length: 100 }, () => mergedPrRef(88));
      const fetchImpl = vi.fn(async () => jsonResponse(fullPage));
      const refs = await readIssueMergedRefs(4, { fetchImpl: fetchImpl as unknown as typeof fetch });
      expect(refs).toEqual({ refs: [88], truncated: true });
      expect(fetchImpl).toHaveBeenCalledTimes(5);
    });

    it('collects closed-unmerged attempts without merged refs, deduped and sorted', async () => {
      const refs = await readIssueMergedRefs(8585, {
        fetchImpl: (async () => jsonResponse([
          unmergedPrRef(8587), unmergedPrRef(8587), unmergedPrRef(8601),
          openPrRef(8700), issueRef(9000),
        ])) as unknown as typeof fetch,
      });
      // A timeline whose only PR references closed unmerged reports empty
      // merged refs — never a guessed landed verdict — with the attempts
      // beside them. The open PR's mention and the issue-to-issue source
      // stay out of both sets.
      expect(refs).toEqual({ refs: [], truncated: false, unmerged: [8587, 8601] });
    });

    it('omits unmerged entirely when the walk finds no closed-unmerged attempt', async () => {
      const refs = await readIssueMergedRefs(9, {
        fetchImpl: (async () => jsonResponse([mergedPrRef(55), openPrRef(56)])) as unknown as typeof fetch,
      });
      // Absent stays absent: no closed-unmerged attempt means no `unmerged`
      // key at all, so callers reading the field never mistake an empty
      // verdict for a checked one.
      expect(refs).toEqual({ refs: [55], truncated: false });
      expect(refs).not.toHaveProperty('unmerged');
    });

    it('keeps a merged PR out of the unmerged set even when both shapes appear', async () => {
      const refs = await readIssueMergedRefs(7, {
        fetchImpl: (async () => jsonResponse([
          mergedPrRef(101), unmergedPrRef(102),
        ])) as unknown as typeof fetch,
      });
      // merged_at wins over state: a merged PR's state is 'closed' too, so
      // without the merged-first split it would count as an attempt that
      // landed nothing.
      expect(refs).toEqual({ refs: [101], truncated: false, unmerged: [102] });
    });

    it('does not mark a PR unmerged when its state is missing or unrecognized', async () => {
      const noState = { event: 'cross-referenced', source: { issue: { number: 77, pull_request: { merged_at: null } } } };
      const otherState = { event: 'cross-referenced', source: { issue: { number: 78, state: 'open', pull_request: { merged_at: null } } } };
      const refs = await readIssueMergedRefs(3, {
        fetchImpl: (async () => jsonResponse([noState, otherState])) as unknown as typeof fetch,
      });
      // Only a proven-closed state marks an attempt: a missing or open
      // state cannot vouch the PR ended, so it emits no mark rather than
      // guessing "attempted".
      expect(refs).toEqual({ refs: [], truncated: false });
      expect(refs).not.toHaveProperty('unmerged');
    });

    it('reports unmerged attempts found inside a truncated walk as a lower bound', async () => {
      const fullPage = Array.from({ length: 99 }, () => ({ event: 'labeled' }));
      fullPage.push(unmergedPrRef(9001));
      const fetchImpl = vi.fn(async () => jsonResponse(fullPage));
      const refs = await readIssueMergedRefs(4, { fetchImpl: fetchImpl as unknown as typeof fetch });
      // Five full pages: the attempts found inside the bound are reported
      // flagged truncated — a lower bound on the attempts that exist, the
      // same honesty the merged half keeps.
      expect(refs).toEqual({ refs: [], truncated: true, unmerged: [9001] });
      expect(fetchImpl).toHaveBeenCalledTimes(5);
    });

    it('accumulates unmerged attempts across timeline pages', async () => {
      const fullPage = Array.from({ length: 99 }, () => ({ event: 'labeled' }));
      fullPage.push(unmergedPrRef(9101));
      const fetchImpl = vi.fn()
        .mockImplementationOnce(async () => jsonResponse(fullPage))
        .mockImplementationOnce(async () => jsonResponse([unmergedPrRef(9102)]));
      const refs = await readIssueMergedRefs(4, { fetchImpl: fetchImpl as unknown as typeof fetch });
      expect(refs).toEqual({ refs: [], truncated: false, unmerged: [9101, 9102] });
      expect(fetchImpl).toHaveBeenCalledTimes(2);
    });

    it('rejects a non-positive issue number without touching the network', async () => {
      const fetchImpl = vi.fn();
      for (const bad of [0, -3, 1.5, NaN]) {
        expect(await readIssueMergedRefs(bad, { fetchImpl: fetchImpl as unknown as typeof fetch })).toBeNull();
      }
      expect(fetchImpl).not.toHaveBeenCalled();
    });
  });

  it('rejects malformed --flag=value spellings with the work usage', async () => {
    // All of these fail validation before any source read, so no deps are needed.
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    for (const args of [
      ['--lane=codex-personal', '--n=0'],
      ['--lane=codex-personal', '--n='],
      ['--n=5x'],
      ['--lane=', '--n=5'],
      ['--lane=a', '--lane=b', '--n=5'],
      ['--json=x', '--lane=codex-personal', '--n=5'],
    ]) {
      expect(await cmdFleetSupplyWork(args)).toBe(2);
    }
    for (const call of err.mock.calls) expect(call[0]).toContain('phm fleet supply --lane <lane>');
  });

  it('prints the work usage and exits 0 for --help/-h beside the work flags', async () => {
    // `phm fleet supply --contributor` is the work-discovery command the
    // contributor plan and report footer point an outside contributor's
    // agent at; `--help` is how that agent asks what the flags mean. Every
    // other verb answers --help wherever it appears — only this parser gated
    // it to the sole argument, so `--contributor --help` read as a usage
    // error (exit 2) instead of help. --help/-h can never be a legitimate
    // value (lane ids and --n spellings reject them), so the flag wins in
    // any position, before or after the mode flags.
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      for (const args of [
        ['--contributor', '--help'],
        ['--contributor', '-h'],
        ['--contributor', '--n', '5', '--help'],
        ['--lane', 'build', '--help'],
        ['--lane', 'build', '-h'],
        ['--json', '--contributor', '--help'],
        ['--help', '--contributor'],
        ['--lane', '--help'],
      ]) {
        log.mockClear();
        expect(await cmdFleetSupplyWork(args)).toBe(0);
        const printed = log.mock.calls.flat().join('\n');
        expect(printed).toContain('phm fleet supply --lane <lane>');
        // The work usage alone is a two-line skeleton; --help must answer the
        // same full reference `phm fleet supply --help` prints — the shared
        // description naming what --contributor lists and where the
        // contribution flow is documented — not stop at the flag spellings.
        expect(printed).toContain('docs/CONTRIBUTE-WITH-AN-AGENT.md');
        expect(printed).toContain('Default: counts launches');
      }
    } finally { log.mockRestore(); }
  });

  it('answers --json usage failures with the typed command envelope', async () => {
    // `phm fleet supply --contributor --json` is the first command an outside
    // contributor's agent runs; a malformed flag must still answer a parseable
    // verdict on stdout — the same {schemaVersion, command, readOnly,
    // error:{code,message,fix}} envelope the node, org and fleet-usage verbs
    // print — never prose on stderr alone. The --json token is read off raw
    // argv, so a bad value BEFORE it (`--n abc --json`) still answers typed:
    // the parse loop has not consumed the flag yet when validation fails.
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      for (const [args, needle] of [
        [['--contributor', '--lane', 'codex', '--json'], 'takes no --lane'],
        [['--contributor', '--n', 'abc', '--json'], 'phm fleet supply'],
        [['--n', 'abc', '--lane', 'build', '--json'], 'phm fleet supply'],
        [['--contributor', '--skip', 'x', '--json'], 'phm fleet supply'],
        [['--lane', 'build', '--skip', '2', '--json'], '--skip'],
        [['--lane', '9bad', '--n', '5', '--json'], 'lane id'],
        [['--lane', 'build', '--n', '500', '--json'], 'phm fleet supply'],
        [['--contributor', '--bogus', '--json'], 'phm fleet supply'],
        [['--json', '--json'], 'phm fleet supply'],
      ] as const) {
        log.mockClear(); err.mockClear();
        expect(await cmdFleetSupplyWork([...args])).toBe(2);
        const out = JSON.parse(log.mock.calls[0]![0]);
        expect(out).toMatchObject({ schemaVersion: 1, command: 'supply', readOnly: true,
          error: { code: 'usage', fix: 'Run: phm fleet supply --help' } });
        expect(out.error.message).toContain(needle);
        // Under --json the refusal is the envelope alone — no prose on stderr.
        expect(err).not.toHaveBeenCalled();
      }
      // Text mode is unchanged: the same refusals still print the usage (and
      // its flag-conflict note) on stderr and nothing on stdout.
      log.mockClear(); err.mockClear();
      expect(await cmdFleetSupplyWork(['--contributor', '--lane', 'codex'])).toBe(2);
      expect(log).not.toHaveBeenCalled();
      expect(err.mock.calls[0]![0]).toContain('takes no --lane');
      expect(err.mock.calls[0]![0]).toContain('phm fleet supply --lane <lane>');
    } finally { log.mockRestore(); err.mockRestore(); }
  });

  describe('contributor mode', () => {
    // The fixture guidance matches readIssues' real template so the emitted
    // item carries exactly what production attaches.
    const issueCandidate = (n: number, title = `Starter ${n}`) => ({
      title, source: `GitHub issue #${n}`, dataClass: 'public' as const,
      guidance: `Reference "Fixes #${n}" in the PR body so the issue closes on merge. See docs/CONTRIBUTE-WITH-AN-AGENT.md for the contribution flow.`,
    });
    const contributorDeps = (root: string) => ({
      runsDir: root,
      readIssues: async () => [issueCandidate(8585, 'Point CONTRIBUTING.md at the Code of Conduct'), issueCandidate(8582, 'Add a Good first issue template')],
      readRoadmap: async () => [{ title: 'Verify leftover milestones', source: 'ROADMAP.md:4' }],
      readTodos: async () => [{ title: 'Fix the flaky probe', source: 'src/core/x.ts:9' }],
      // Every contributor-mode deps object must stub the PR scan and the
      // per-issue timeline reads: the real readers hit GitHub, and tests
      // stay hermetic like every other source. checkoutRemoteRepos is
      // stubbed to the canonical repo so the blob-URL verdict does not
      // depend on which remote the test checkout happens to carry — a
      // fork-only clone would withhold the links these tests assert.
      readPrRefs: async () => ({ scanned: 0, refs: new Map<number, readonly number[]>() }),
      readMergedRefs: async () => ({ refs: [], truncated: false }),
      checkoutRemoteRepos: () => ['ashlrai/phantom'],
    });
    const runContributor = async (args: string[], deps: Parameters<typeof cmdFleetSupplyWork>[1]) => {
      const out: string[] = [];
      vi.spyOn(console, 'log').mockImplementation((s: string) => { out.push(s); });
      const code = await cmdFleetSupplyWork(args, deps);
      return { code, report: JSON.parse(out[0]!) as {
        schema: string; readOnly: true; repo: string; repoUrl: string; guide: string; guideUrl: string; readiness: string; nodeJoin: string;
        checkoutElsewhere?: string; checkoutRemotes?: string[]; checkoutRemoteFix?: string;
        requested: number; skip: number; emitted: number; available: number; gap: number; nextSkip?: number; goodFirst?: true;
        sources: Record<string, { status: string; count: number | null; fix?: string; total?: number }>;
        items: { kind: string; ref: string; title: string; url?: string; excerpt?: string; guidance?: string; labels?: string[]; createdAt?: string; updatedAt?: string; commentCount?: number; assigned?: boolean; locked?: boolean; goodFirstIssue?: true; triageHold?: string[]; notWorkable?: string[]; authorAssociation?: string; reactionCount?: number; inFlightPrs?: number[]; claimActivity?: string; landedRefs?: number[]; unmergedRefs?: number[]; mergedRefsUnknown?: boolean }[];
        inFlight: { issue: number; prs: number[]; claimActivity?: string }[];
        mergedRefs: { issue: number; prs: number[]; truncated?: boolean }[];
        unmergedRefs: { issue: number; prs: number[]; truncated?: boolean }[];
        mergedRefsUnknown: number[];
        flagged: { issue: number; assigned?: true; locked?: true; triageHold?: string[]; notWorkable?: string[] }[];
      } };
    };

    it('lists the same scanned work as items, with issue URLs and no queue or lane', async () => {
      const root = mkdtempSync(join(tmpdir(), 'supply-runs-'));
      try {
        // No queue file at all: contributor mode never reads router-queue.md,
        // so its absence cannot degrade the report the way it does --lane.
        const { code, report } = await runContributor(['--contributor', '--json'], contributorDeps(root));
        expect(code).toBe(0);
        expect(report.schema).toBe('fleet.supply-contributor.v1');
        // The listing only reads — issues, PRs and checkout files — and
        // writes nothing, so the --json envelope carries the same readOnly
        // marker the sibling fleet read reports do.
        expect(report.readOnly).toBe(true);
        // The report names the tracker every repo-relative string resolves
        // against — guide and item refs — so a --json consumer with no clone
        // never guesses the repository, the same repo/repoUrl pair the
        // contributor plan carries.
        expect(report.repo).toBe('ashlrai/phantom');
        expect(report.repoUrl).toBe('https://github.com/ashlrai/phantom');
        expect(report.guide).toBe('docs/CONTRIBUTE-WITH-AN-AGENT.md');
        expect(report.guideUrl).toBe('https://github.com/ashlrai/phantom/blob/master/docs/CONTRIBUTE-WITH-AN-AGENT.md');
        // The report is the work-discovery surface, so it names the same
        // readiness command the contributor plan, every verb answer and
        // `phm node join`'s reply carry as `readiness` — sourced from the
        // canonical constant, never a drifted copy.
        expect(report.readiness).toBe(CONTRIBUTOR_READINESS_COMMAND);
        expect(report.readiness).toBe('phm node contributor status --json');
        // The report also names the works-today compute join every
        // contributor --json surface carries as `nodeJoin` — sourced from
        // the canonical constant, never a drifted copy — so a --json
        // consumer that stops at this work-discovery surface still gets the
        // runnable "offer compute" pointer alongside the work list.
        expect(report.nodeJoin).toBe(CONTRIBUTOR_NODE_JOIN_COMMAND);
        expect(report.nodeJoin).toBe('phm node join --owner <scope> --watch');
        expect(report.requested).toBe(20);
        expect(report.emitted).toBe(4);
        // The page held every deduplicated item, so available matches emitted.
        expect(report.available).toBe(4);
        expect(report.items.map(i => i.kind)).toEqual(['issue', 'issue', 'roadmap', 'todo']);
        // Issue items carry the scan's closing guidance verbatim: the "Fixes
        // #N" PR-body reference a merged pull request needs, so finished work
        // stops being listed as open supply. Checkout-local items carry none.
        expect(report.items[0]).toEqual({
          kind: 'issue', ref: 'GitHub issue #8585',
          title: 'Point CONTRIBUTING.md at the Code of Conduct',
          url: 'https://github.com/ashlrai/phantom/issues/8585',
          guidance: 'Reference "Fixes #8585" in the PR body so the issue closes on merge. See docs/CONTRIBUTE-WITH-AN-AGENT.md for the contribution flow.',
        });
        expect(report.items[1]).toMatchObject({
          guidance: 'Reference "Fixes #8582" in the PR body so the issue closes on merge. See docs/CONTRIBUTE-WITH-AN-AGENT.md for the contribution flow.',
        });
        // Checkout-local items carry the file's blob URL on the named repo —
        // `#L<n>` anchored to the ref's line — so every item resolves without
        // a clone; they still carry no guidance.
        expect(report.items[2]).toEqual({
          kind: 'roadmap', ref: 'ROADMAP.md:4', title: 'Verify leftover milestones',
          url: 'https://github.com/ashlrai/phantom/blob/master/ROADMAP.md#L4',
        });
        expect(report.items[2]).not.toHaveProperty('guidance');
        expect(report.items[3]).toEqual({
          kind: 'todo', ref: 'src/core/x.ts:9', title: 'Fix the flaky probe',
          url: 'https://github.com/ashlrai/phantom/blob/master/src/core/x.ts#L9',
        });
        expect(report.sources).toEqual({
          issues: { status: 'ok', count: 2 },
          roadmap: { status: 'ok', count: 1 },
          todos: { status: 'ok', count: 1 },
          prs: { status: 'ok', count: 0 },
          timelines: { status: 'ok', count: 2 },
        });
        expect(report.sources).not.toHaveProperty('queue');
        // A clean PR scan marks nothing: no open pull request claims these issues.
        expect(report.inFlight).toEqual([]);
        expect(report.mergedRefs).toEqual([]);
        // Every timeline read succeeded, so no issue's landed-work verdict is unknown.
        expect(report.mergedRefsUnknown).toEqual([]);
      } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it('names the contributor-readiness command and the compute join in the JSON report and the text footer', async () => {
      const root = mkdtempSync(join(tmpdir(), 'supply-runs-'));
      try {
        // The work-discovery surface is where a contributor lands first, so
        // both output shapes point back at the readiness read the plan, the
        // verb answers and `phm node join`'s reply all carry — and at the
        // works-today compute join every contributor --json surface carries
        // as `nodeJoin`: code via a fork pull request and compute via node
        // join are the two self-serve contributions, and a text reader gets
        // the same pointers a --json consumer does.
        const deps = contributorDeps(root);
        const { code, report } = await runContributor(['--contributor', '--json'], deps);
        expect(code).toBe(0);
        expect(report.readiness).toBe(CONTRIBUTOR_READINESS_COMMAND);
        expect(report.nodeJoin).toBe(CONTRIBUTOR_NODE_JOIN_COMMAND);
        const out: string[] = [];
        vi.spyOn(console, 'log').mockImplementation((s: string) => { out.push(s); });
        expect(await cmdFleetSupplyWork(['--contributor'], deps)).toBe(0);
        expect(out.join('\n')).toContain(`contributor readiness: ${CONTRIBUTOR_READINESS_COMMAND}`);
        expect(out.join('\n')).toContain(`offer this machine's compute: ${CONTRIBUTOR_NODE_JOIN_COMMAND}`);
      } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it('honors --n and --flag=value spellings, defaulting to a bounded page', async () => {
      const root = mkdtempSync(join(tmpdir(), 'supply-runs-'));
      try {
        for (const args of [['--contributor', '--n', '2', '--json'], ['--contributor', '--n=2', '--json']]) {
          const { code, report } = await runContributor(args, contributorDeps(root));
          expect(code).toBe(0);
          expect(report.requested).toBe(2);
          expect(report.emitted).toBe(2);
          expect(report.gap).toBe(0);
          // The page filled its bound but the scan found four items: available
          // keeps a full page from reading as the whole supply.
          expect(report.available).toBe(4);
        }
      } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it('pages the ranked list with --skip and names the next offset', async () => {
      const root = mkdtempSync(join(tmpdir(), 'supply-runs-'));
      try {
        // --skip reads the next window of the identical ranking --n bounds:
        // the first page's tail becomes the second page's head, so supply
        // ranked past the first --n items stays reachable instead of
        // `available` naming work no flag could emit. The fixture ranks the
        // two issues, then the roadmap line, then the todo comment.
        const first = await runContributor(['--contributor', '--n', '2', '--json'], contributorDeps(root));
        expect(first.code).toBe(0);
        expect(first.report.items.map(i => i.ref)).toEqual(['GitHub issue #8585', 'GitHub issue #8582']);
        expect(first.report.skip).toBe(0);
        expect(first.report.nextSkip).toBe(2);
        const second = await runContributor(['--contributor', '--n', '2', '--skip', '2', '--json'], contributorDeps(root));
        expect(second.code).toBe(0);
        expect(second.report.items.map(i => i.ref)).toEqual(['ROADMAP.md:4', 'src/core/x.ts:9']);
        expect(second.report.skip).toBe(2);
        expect(second.report.requested).toBe(2);
        expect(second.report.emitted).toBe(2);
        expect(second.report.available).toBe(4);
        expect(second.report.gap).toBe(0);
        // The page reached the end of the ranked list, so no further window
        // exists and nextSkip stays absent rather than pointing past it.
        expect(second.report).not.toHaveProperty('nextSkip');
        // --skip=2 spells the same offset as --skip 2.
        const eq = await runContributor(['--contributor', '--n=2', '--skip=2', '--json'], contributorDeps(root));
        expect(eq.code).toBe(0);
        expect(eq.report.items.map(i => i.ref)).toEqual(['ROADMAP.md:4', 'src/core/x.ts:9']);
        expect(eq.report.skip).toBe(2);
      } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it('reports an honest empty page when --skip passes the end of the ranked list', async () => {
      const root = mkdtempSync(join(tmpdir(), 'supply-runs-'));
      try {
        // A skip beyond the ranked supply emits nothing rather than
        // wrapping or clamping: emitted 0, gap the whole requested page,
        // and no nextSkip since no window follows an empty one.
        const { code, report } = await runContributor(['--contributor', '--n', '5', '--skip', '10', '--json'], contributorDeps(root));
        expect(code).toBe(0);
        expect(report.skip).toBe(10);
        expect(report.emitted).toBe(0);
        expect(report.available).toBe(4);
        expect(report.gap).toBe(5);
        expect(report.items).toEqual([]);
        expect(report).not.toHaveProperty('nextSkip');
      } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it('refuses --skip without --contributor before any source read', async () => {
      // --skip pages only the --contributor ranked list; the --lane
      // suggestion path and a bare --n have no ranked window to skip into,
      // so the flag is refused rather than silently ignored — the same
      // fail-loud contract --contributor applies to --lane. All of these
      // fail before any source read, so no deps are needed.
      const err = vi.spyOn(console, 'error').mockImplementation(() => {});
      for (const args of [
        ['--lane', 'codex-personal', '--n', '5', '--skip', '2', '--json'],
        ['--n', '5', '--skip', '2', '--json'],
        ['--skip', '2', '--json'],
      ]) {
        expect(await cmdFleetSupplyWork(args)).toBe(2);
      }
      for (const call of err.mock.calls) expect(call[0]).toContain('--skip');
    });

    it('limits the page to issues carrying the good first issue label with --good-first', async () => {
      const root = mkdtempSync(join(tmpdir(), 'supply-runs-'));
      try {
        const labeled = (n: number, title: string, labels?: string[]) => ({
          title, source: `GitHub issue #${n}`, dataClass: 'public' as const, labels,
          guidance: `Reference "Fixes #${n}" in the PR body so the issue closes on merge. See docs/CONTRIBUTE-WITH-AN-AGENT.md for the contribution flow.`,
        });
        const mergedReads: number[] = [];
        const deps = {
          ...contributorDeps(root),
          readIssues: async () => [
            labeled(11, 'Plain issue work'),
            labeled(12, 'Starter issue work', ['good first issue']),
            labeled(13, 'Cased starter work', [' Good First Issue ']),
            labeled(14, 'Help wanted work', ['help wanted']),
          ],
          readMergedRefs: async (issue: number) => { mergedReads.push(issue); return { refs: [], truncated: false }; },
        };
        const { code, report } = await runContributor(['--contributor', '--good-first', '--json'], deps);
        expect(code).toBe(0);
        expect(report.goodFirst).toBe(true);
        expect(report.available).toBe(2);
        expect(report.emitted).toBe(2);
        expect(report.items.map(i => i.ref)).toEqual(['GitHub issue #12', 'GitHub issue #13']);
        // The dropped issues never pay a merged-reference read.
        expect([...mergedReads].sort((a, b) => a - b)).toEqual([12, 13]);
        // Source counts stay the unfiltered scan's.
        expect(report.sources.issues).toMatchObject({ status: 'ok', count: 4 });
        const first = await runContributor(['--contributor', '--good-first', '--n', '1', '--json'], deps);
        expect(first.report.items.map(i => i.ref)).toEqual(['GitHub issue #12']);
        expect(first.report.nextSkip).toBe(1);
        const second = await runContributor(['--contributor', '--good-first', '--n', '1', '--skip', '1', '--json'], deps);
        expect(second.report.items.map(i => i.ref)).toEqual(['GitHub issue #13']);
        expect(second.report).not.toHaveProperty('nextSkip');
        const plain = await runContributor(['--contributor', '--json'], contributorDeps(root));
        expect(plain.report).not.toHaveProperty('goodFirst');
      } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it('names the good-first narrowing in text mode', async () => {
      const root = mkdtempSync(join(tmpdir(), 'supply-runs-'));
      try {
        const out: string[] = [];
        vi.spyOn(console, 'log').mockImplementation((s: string) => { out.push(s); });
        const deps = {
          ...contributorDeps(root),
          readIssues: async () => [{
            title: 'Starter issue work', source: 'GitHub issue #12', dataClass: 'public' as const,
            labels: ['good first issue'],
            guidance: 'Reference "Fixes #12" in the PR body so the issue closes on merge. See docs/CONTRIBUTE-WITH-AN-AGENT.md for the contribution flow.',
          }],
        };
        expect(await cmdFleetSupplyWork(['--contributor', '--good-first'], deps)).toBe(0);
        const text = out.join('\n');
        expect(text).toContain("'good first issue' label only - 1 of 3 scanned items carry the maintainer's starter mark");
        expect(text).toContain('found 1 of 1 available');
      } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it('refuses --good-first without --contributor before any source read', async () => {
      const err = vi.spyOn(console, 'error').mockImplementation(() => {});
      for (const args of [
        ['--good-first', '--json'],
        ['--lane', 'codex-personal', '--n', '5', '--good-first', '--json'],
        ['--n', '5', '--good-first', '--json'],
        ['--contributor', '--lane', 'codex-personal', '--good-first', '--json'],
        ['--good-first=x', '--contributor', '--json'],
        ['--good-first', '--good-first', '--contributor', '--json'],
      ]) {
        expect(await cmdFleetSupplyWork(args)).toBe(2);
      }
      for (const call of err.mock.calls) expect(call[0]).toContain('--good-first');
    });

    it('names the mode flag an orphaned --n needs rather than a lane-id error', async () => {
      // `--n` bounds a mode's page — the --lane suggestion count or the
      // --contributor ranked window. With neither mode flag it has nothing
      // to bound, so the refusal names the missing mode: the lane-id check
      // must never answer a --lane the caller never typed as malformed.
      // Fails before any source read, so no deps are needed.
      const err = vi.spyOn(console, 'error').mockImplementation(() => {});
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      try {
        for (const args of [['--n', '5'], ['--n=5'], ['--n', '5', '--json']]) {
          err.mockClear(); log.mockClear();
          expect(await cmdFleetSupplyWork(args)).toBe(2);
          const text = args.includes('--json')
            ? JSON.parse(log.mock.calls[0]![0]).error.message
            : err.mock.calls[0]![0];
          expect(text).toContain('--n');
          expect(text).toContain('--contributor');
          expect(text).not.toContain('must be a lane id');
        }
      } finally { err.mockRestore(); log.mockRestore(); }
    });

    it('rejects malformed --skip values before any source read', async () => {
      // The usage line promises `--skip <n>` as a non-negative index; a
      // non-digit, a negative, a leading zero, a value past the six-digit
      // bound, a flag in the value's place, a missing value, an empty
      // inline spelling and a duplicate all fail validation before any
      // source read — the same fail-fast contract the --n bound pins.
      const err = vi.spyOn(console, 'error').mockImplementation(() => {});
      for (const args of [
        ['--contributor', '--skip', 'abc', '--json'],
        ['--contributor', '--skip', '-1', '--json'],
        ['--contributor', '--skip', '007', '--json'],
        ['--contributor', '--skip', '1000000', '--json'],
        ['--contributor', '--skip', '--json'],
        ['--contributor', '--skip'],
        ['--contributor', '--skip='],
        ['--contributor', '--skip', '2', '--skip', '3', '--json'],
      ]) {
        expect(await cmdFleetSupplyWork(args)).toBe(2);
      }
      for (const call of err.mock.calls) expect(call[0]).toContain('phm fleet supply');
    });

    it('names the skip offset and the next page in the text footer', async () => {
      const root = mkdtempSync(join(tmpdir(), 'supply-runs-'));
      try {
        const out: string[] = [];
        vi.spyOn(console, 'log').mockImplementation((s: string) => { out.push(s); });
        // First page: four items ranked, --n 2 emits two and names the
        // --skip that reaches the rest — the count alone used to say more
        // existed with no flag that could show it.
        expect(await cmdFleetSupplyWork(['--contributor', '--n', '2'], contributorDeps(root))).toBe(0);
        let text = out.join('\n');
        expect(text).toContain('Requested 2; found 2 of 4 available; gap 0. More supply remains — re-run with --skip 2 for the next page.');
        // Second page: the skip offset is named and the page reaches the
        // end of the ranked list, so no further-page hint prints.
        out.length = 0;
        expect(await cmdFleetSupplyWork(['--contributor', '--n', '2', '--skip', '2'], contributorDeps(root))).toBe(0);
        text = out.join('\n');
        expect(text).toContain('Requested 2 after skipping 2; found 2 of 4 available; gap 0.');
        expect(text).not.toContain('next page');
      } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it('rejects --n outside the documented 1-100 bound before any source read', async () => {
      // The usage line promises `--n <1-100>`; the digit pattern admits up to
      // three digits, so the explicit bound is what refuses 101-999, and a
      // leading zero or non-digit never reaches it. All of these fail
      // validation before any source read, so no deps are needed — the same
      // fail-fast contract the malformed --flag=value spellings test pins.
      const err = vi.spyOn(console, 'error').mockImplementation(() => {});
      for (const args of [
        ['--contributor', '--n', '101', '--json'],
        ['--contributor', '--n=999', '--json'],
        ['--contributor', '--n', '0', '--json'],
        ['--lane', 'codex-personal', '--n', '500', '--json'],
      ]) {
        expect(await cmdFleetSupplyWork(args)).toBe(2);
      }
      for (const call of err.mock.calls) expect(call[0]).toContain('phm fleet supply');
    });

    it('counts distinct issues that share a title as separate available supply', async () => {
      const root = mkdtempSync(join(tmpdir(), 'supply-runs-'));
      try {
        // Two open issues filed under one title are two tracker rows — the
        // report must list and count both, or `available` underreports the
        // pickable supply a contributor scans for. Each still gets its own
        // claim and landed-work marks.
        const { code, report } = await runContributor(['--contributor', '--json'], {
          ...contributorDeps(root),
          readIssues: async () => [
            issueCandidate(7001, 'Document the fleet supply report'),
            issueCandidate(7002, 'Document the fleet supply report'),
          ],
          readPrRefs: async () => ({ scanned: 1, refs: new Map<number, readonly number[]>([[7002, [12010]]]) }),
          readMergedRefs: async (issue: number) => issue === 7001 ? { refs: [11990], truncated: false } : { refs: [], truncated: false },
        });
        expect(code).toBe(0);
        // The checkout-local candidates carry distinct titles, so the whole
        // scan is four items — two of them same-title issues.
        expect(report.available).toBe(4);
        expect(report.emitted).toBe(4);
        // #7001's merged reference demotes it behind every clean item —
        // #7002's open-PR claim is a mark, not landed-work evidence, so it
        // stays in the clean tier ahead of the possibly-landed issue.
        expect(report.items.map(i => i.ref)).toEqual([
          'GitHub issue #7002', 'ROADMAP.md:4', 'src/core/x.ts:9', 'GitHub issue #7001',
        ]);
        // The marks stay per-issue: only #7002 is claimed by an open PR and
        // only #7001 carries a merged reference.
        expect(report.inFlight).toEqual([{ issue: 7002, prs: [12010] }]);
        expect(report.mergedRefs).toEqual([{ issue: 7001, prs: [11990] }]);
      } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it('prints refs, titles and issue URLs in text mode and writes nothing', async () => {
      const root = mkdtempSync(join(tmpdir(), 'supply-runs-'));
      try {
        const out: string[] = [];
        vi.spyOn(console, 'log').mockImplementation((s: string) => { out.push(s); });
        expect(await cmdFleetSupplyWork(['--contributor', '--n', '4'], contributorDeps(root))).toBe(0);
        const text = out.join('\n');
        expect(text).toContain('GitHub issue #8585 — Point CONTRIBUTING.md at the Code of Conduct');
        expect(text).toContain('https://github.com/ashlrai/phantom/issues/8585');
        // Each issue item's closing instruction prints verbatim under its URL;
        // the roadmap and todo items carry none, so exactly two lines match.
        expect(text.match(/Reference "Fixes #\d+" in the PR body/g)).toHaveLength(2);
        expect(text).toContain('ROADMAP.md:4 — Verify leftover milestones');
        expect(text).toContain('src/core/x.ts:9 — Fix the flaky probe');
        // Checkout-local items print their blob URL under the ref line too,
        // and the footer names the tracker and the flow doc's fetchable URL —
        // the text report resolves without a clone just like the JSON one.
        expect(text).toContain('https://github.com/ashlrai/phantom/blob/master/ROADMAP.md#L4');
        expect(text).toContain('https://github.com/ashlrai/phantom/blob/master/src/core/x.ts#L9');
        expect(text).toContain('Requested 4; found 4 of 4 available; gap 0.');
        expect(text).toContain('https://github.com/ashlrai/phantom/blob/master/docs/CONTRIBUTE-WITH-AN-AGENT.md');
        expect(text).toContain('nothing was written');
      } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it('carries the issue\'s own labels onto contributor items in JSON and text', async () => {
      const root = mkdtempSync(join(tmpdir(), 'supply-runs-'));
      try {
        // The maintainer-applied starter curation the admission check matched
        // on stays visible on the item: a contributor weighing 'good first
        // issue' against a bare TODO scan hit sees the label, not just the
        // title. Labels arrive sorted and deduplicated however the candidate
        // spelled them.
        const deps = {
          ...contributorDeps(root),
          readIssues: async () => [{
            title: 'Starter labeled', source: 'GitHub issue #9001', dataClass: 'public' as const,
            labels: ['help wanted', 'good first issue', 'bug', 'good first issue'],
            guidance: 'Reference "Fixes #9001" in the PR body so the issue closes on merge. See docs/CONTRIBUTE-WITH-AN-AGENT.md for the contribution flow.',
          }],
        };
        const { code, report } = await runContributor(['--contributor', '--json'], deps);
        expect(code).toBe(0);
        expect(report.items[0]).toMatchObject({
          kind: 'issue', ref: 'GitHub issue #9001',
          labels: ['bug', 'good first issue', 'help wanted'],
        });
        // Text mode prints the same sorted list under the issue URL; the
        // checkout-local items carry no labels and print no labels line.
        const out: string[] = [];
        vi.spyOn(console, 'log').mockImplementation((s: string) => { out.push(s); });
        expect(await cmdFleetSupplyWork(['--contributor'], deps)).toBe(0);
        const text = out.join('\n');
        expect(text).toContain('labels: bug, good first issue, help wanted');
        expect(text.match(/labels: /g)).toHaveLength(1);
      } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it('carries the issue activity triple into JSON items and prints it in text', async () => {
      const root = mkdtempSync(join(tmpdir(), 'supply-runs-'));
      try {
        // The freshness signal an open-issue listing otherwise hides: when
        // the issue was filed, when it was last touched and how many comments
        // it carries — real tracker fields the scan already reads.
        const deps = {
          ...contributorDeps(root),
          readIssues: async () => [{
            title: 'Activity issue', source: 'GitHub issue #9003', dataClass: 'public' as const,
            createdAt: '2026-11-24T10:00:00Z', updatedAt: '2026-11-30T12:00:00Z', commentCount: 2,
            guidance: 'Reference "Fixes #9003" in the PR body so the issue closes on merge. See docs/CONTRIBUTE-WITH-AN-AGENT.md for the contribution flow.',
          }],
        };
        const { code, report } = await runContributor(['--contributor', '--json'], deps);
        expect(code).toBe(0);
        expect(report.items[0]).toMatchObject({
          kind: 'issue', ref: 'GitHub issue #9003',
          createdAt: '2026-11-24T10:00:00Z', updatedAt: '2026-11-30T12:00:00Z', commentCount: 2,
        });
        // Checkout-local items carry no tracker activity.
        expect(report.items.find(i => i.kind === 'roadmap')).not.toHaveProperty('createdAt');
        const out: string[] = [];
        vi.spyOn(console, 'log').mockImplementation((s: string) => { out.push(s); });
        expect(await cmdFleetSupplyWork(['--contributor'], deps)).toBe(0);
        const text = out.join('\n');
        expect(text).toContain('opened 2026-11-24, last activity 2026-11-30, 2 comments');
        // Only the issue item prints the line — roadmap and todo items have none.
        expect(text.match(/last activity/g)).toHaveLength(1);
      } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it('marks tracker-assigned issues as claimed work in JSON and text', async () => {
      const root = mkdtempSync(join(tmpdir(), 'supply-runs-'));
      try {
        // The claim signal the PR scans cannot see before a PR exists: the
        // tracker itself names an owner. The mark is a boolean on the item —
        // assignee identities never reach the report — and only issue items
        // can carry it.
        const deps = {
          ...contributorDeps(root),
          readIssues: async () => [
            { title: 'Owned issue', source: 'GitHub issue #9004', dataClass: 'public' as const, assigned: true,
              guidance: 'Reference "Fixes #9004" in the PR body so the issue closes on merge. See docs/CONTRIBUTE-WITH-AN-AGENT.md for the contribution flow.' },
            { title: 'Unowned issue', source: 'GitHub issue #9005', dataClass: 'public' as const,
              guidance: 'Reference "Fixes #9005" in the PR body so the issue closes on merge. See docs/CONTRIBUTE-WITH-AN-AGENT.md for the contribution flow.' },
          ],
        };
        const { code, report } = await runContributor(['--contributor', '--json'], deps);
        expect(code).toBe(0);
        expect(report.items.find(i => i.ref === 'GitHub issue #9004')).toMatchObject({ assigned: true });
        expect(report.items.find(i => i.ref === 'GitHub issue #9005')).not.toHaveProperty('assigned');
        // Checkout-local items never carry tracker assignment — even a
        // hand-built candidate smuggling the flag in emits no mark.
        const smuggled = supplyContributorItems([{ title: 'Roadmap work', source: 'ROADMAP.md:2', assigned: true }], 5);
        expect(smuggled[0]).not.toHaveProperty('assigned');
        const out: string[] = [];
        vi.spyOn(console, 'log').mockImplementation((s: string) => { out.push(s); });
        expect(await cmdFleetSupplyWork(['--contributor'], deps)).toBe(0);
        const text = out.join('\n');
        // One indented caveat line under the marked item — the flagged
        // demotion's footer notice names the same mark mid-sentence, so
        // the count anchors to the per-item line's leading indent.
        expect(text.match(/^ {2}assigned on the tracker/gm)).toHaveLength(1);
        expect(text).toContain('check the assignee and comments before starting');
      } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it('marks tracker-locked issues in JSON and text', async () => {
      const root = mkdtempSync(join(tmpdir(), 'supply-runs-'));
      try {
        // The conversation-state signal the PR and label scans cannot see:
        // the tracker itself reports commenting disabled, so picked work
        // cannot ask clarifying questions on the issue — the mark is a
        // boolean on the item and only issue items can carry it.
        const deps = {
          ...contributorDeps(root),
          readIssues: async () => [
            { title: 'Locked issue', source: 'GitHub issue #9014', dataClass: 'public' as const, locked: true,
              guidance: 'Reference "Fixes #9014" in the PR body so the issue closes on merge. See docs/CONTRIBUTE-WITH-AN-AGENT.md for the contribution flow.' },
            { title: 'Open issue', source: 'GitHub issue #9015', dataClass: 'public' as const,
              guidance: 'Reference "Fixes #9015" in the PR body so the issue closes on merge. See docs/CONTRIBUTE-WITH-AN-AGENT.md for the contribution flow.' },
          ],
        };
        const { code, report } = await runContributor(['--contributor', '--json'], deps);
        expect(code).toBe(0);
        expect(report.items.find(i => i.ref === 'GitHub issue #9014')).toMatchObject({ locked: true });
        expect(report.items.find(i => i.ref === 'GitHub issue #9015')).not.toHaveProperty('locked');
        // Checkout-local items never carry tracker lock state — even a
        // hand-built candidate smuggling the flag in emits no mark.
        const smuggled = supplyContributorItems([{ title: 'Roadmap work', source: 'ROADMAP.md:2', locked: true }], 5);
        expect(smuggled[0]).not.toHaveProperty('locked');
        const out: string[] = [];
        vi.spyOn(console, 'log').mockImplementation((s: string) => { out.push(s); });
        expect(await cmdFleetSupplyWork(['--contributor'], deps)).toBe(0);
        const text = out.join('\n');
        expect(text.match(/conversation locked on the tracker/g)).toHaveLength(1);
        expect(text).toContain('commenting is disabled, so you cannot ask questions there');
      } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it('marks issues carrying a triage hold label beside a supply label', async () => {
      const root = mkdtempSync(join(tmpdir(), 'supply-runs-'));
      try {
        // docs/COMMUNITY.md's triage vocabulary names 'needs-info' and
        // 'needs-triage' as the "not ready yet" half of the supply labels —
        // labels are independent marks, not a state machine, so a hold label
        // can sit beside 'agent-ready' when the ready marks are stale or the
        // report is being re-triaged. The item keeps its place in the list —
        // the mark is a caveat, not an exclusion — but names the hold
        // labels in canonical spelling so the contributor checks the issue
        // and its latest comments before investing.
        const deps = {
          ...contributorDeps(root),
          readIssues: async () => [
            { title: 'Held issue', source: 'GitHub issue #9006', dataClass: 'public' as const,
              labels: ['agent-ready', 'Needs-Triage'],
              guidance: 'Reference "Fixes #9006" in the PR body so the issue closes on merge. See docs/CONTRIBUTE-WITH-AN-AGENT.md for the contribution flow.' },
            { title: 'Doubly held', source: 'GitHub issue #9007', dataClass: 'public' as const,
              labels: ['needs-info', 'needs-triage', 'help wanted'],
              guidance: 'Reference "Fixes #9007" in the PR body so the issue closes on merge. See docs/CONTRIBUTE-WITH-AN-AGENT.md for the contribution flow.' },
            { title: 'Clean issue', source: 'GitHub issue #9008', dataClass: 'public' as const,
              labels: ['good first issue'],
              guidance: 'Reference "Fixes #9008" in the PR body so the issue closes on merge. See docs/CONTRIBUTE-WITH-AN-AGENT.md for the contribution flow.' },
          ],
        };
        const { code, report } = await runContributor(['--contributor', '--json'], deps);
        expect(code).toBe(0);
        // The mark lists the canonical sorted hold spellings — 'Needs-Triage'
        // matches case-insensitively and emits lowercase; both holds on one
        // issue sort together. The item itself is unchanged: still listed,
        // still carrying its own labels and guidance.
        expect(report.items.find(i => i.ref === 'GitHub issue #9006')).toMatchObject({
          triageHold: ['needs-triage'], labels: ['Needs-Triage', 'agent-ready'],
        });
        expect(report.items.find(i => i.ref === 'GitHub issue #9007')).toMatchObject({
          triageHold: ['needs-info', 'needs-triage'],
        });
        // A supply label with no hold beside it carries no mark — 'good
        // first issue' alone reads as verified starter work.
        expect(report.items.find(i => i.ref === 'GitHub issue #9008')).not.toHaveProperty('triageHold');
        // Checkout-local items never carry tracker labels, so they never
        // carry the mark either.
        for (const item of report.items.filter(i => i.kind !== 'issue')) {
          expect(item).not.toHaveProperty('triageHold');
        }
        const out: string[] = [];
        vi.spyOn(console, 'log').mockImplementation((s: string) => { out.push(s); });
        expect(await cmdFleetSupplyWork(['--contributor'], deps)).toBe(0);
        const text = out.join('\n');
        // One indented caveat line per held item — the flagged demotion's
        // footer notice names the same marks mid-sentence, so the count
        // anchors to the per-item lines' leading indent.
        expect(text.match(/^ {2}triage hold:/gm)).toHaveLength(2);
        expect(text).toContain('triage hold: needs-triage — this issue may not be ready yet; check it and its latest comments before starting');
        expect(text).toContain('triage hold: needs-info, needs-triage — this issue may not be ready yet');
      } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it('marks issues carrying a not-workable label beside a supply label', async () => {
      const root = mkdtempSync(join(tmpdir(), 'supply-runs-'));
      try {
        // GitHub's default close-out labels — 'duplicate', 'invalid',
        // 'question', 'wontfix' — are the tracker's own "probably not
        // workable" vocabulary. Labels are independent marks, so one can
        // sit beside 'agent-ready' when the ready marks are stale or the
        // negative mark is: the item keeps its place in the list — the
        // mark is a caveat, not an exclusion — but names the labels in
        // canonical spelling so the contributor checks the issue and its
        // latest comments before investing.
        const deps = {
          ...contributorDeps(root),
          readIssues: async () => [
            { title: 'Wontfix issue', source: 'GitHub issue #9011', dataClass: 'public' as const,
              labels: ['agent-ready', 'WontFix'],
              guidance: 'Reference "Fixes #9011" in the PR body so the issue closes on merge. See docs/CONTRIBUTE-WITH-AN-AGENT.md for the contribution flow.' },
            { title: 'Double marked', source: 'GitHub issue #9012', dataClass: 'public' as const,
              labels: ['duplicate', 'question', 'help wanted'],
              guidance: 'Reference "Fixes #9012" in the PR body so the issue closes on merge. See docs/CONTRIBUTE-WITH-AN-AGENT.md for the contribution flow.' },
            { title: 'Clean issue', source: 'GitHub issue #9013', dataClass: 'public' as const,
              labels: ['good first issue'],
              guidance: 'Reference "Fixes #9013" in the PR body so the issue closes on merge. See docs/CONTRIBUTE-WITH-AN-AGENT.md for the contribution flow.' },
          ],
        };
        const { code, report } = await runContributor(['--contributor', '--json'], deps);
        expect(code).toBe(0);
        // The mark lists the canonical sorted spellings — 'WontFix' matches
        // case-insensitively and emits lowercase; both marks on one issue
        // sort together. The item itself is unchanged: still listed,
        // still carrying its own labels and guidance.
        expect(report.items.find(i => i.ref === 'GitHub issue #9011')).toMatchObject({
          notWorkable: ['wontfix'], labels: ['WontFix', 'agent-ready'],
        });
        expect(report.items.find(i => i.ref === 'GitHub issue #9012')).toMatchObject({
          notWorkable: ['duplicate', 'question'],
        });
        // A supply label with no close-out mark beside it carries no field —
        // 'good first issue' alone reads as verified starter work.
        expect(report.items.find(i => i.ref === 'GitHub issue #9013')).not.toHaveProperty('notWorkable');
        // Checkout-local items never carry tracker labels, so they never
        // carry the mark either.
        for (const item of report.items.filter(i => i.kind !== 'issue')) {
          expect(item).not.toHaveProperty('notWorkable');
        }
        const out: string[] = [];
        vi.spyOn(console, 'log').mockImplementation((s: string) => { out.push(s); });
        expect(await cmdFleetSupplyWork(['--contributor'], deps)).toBe(0);
        const text = out.join('\n');
        // One indented caveat line per marked item — the flagged demotion's
        // footer notice names the same marks mid-sentence, so the count
        // anchors to the per-item lines' leading indent; the clean issue
        // and the checkout-local items print none.
        expect(text.match(/^ {2}not workable:/gm)).toHaveLength(2);
        expect(text).toContain('not workable: wontfix — the tracker may already have judged this issue unpickable; check it and its latest comments before starting');
        expect(text).toContain('not workable: duplicate, question — the tracker may already have judged this issue unpickable');
      } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it('carries the issue author association onto contributor items in JSON and text', async () => {
      const root = mkdtempSync(join(tmpdir(), 'supply-runs-'));
      try {
        // The provenance half of the trust signals: who filed the issue —
        // a project member or a community report — rides the item beside
        // the vetting marks, reported verbatim in GitHub's documented
        // spelling. Only issue items can carry it, and only a documented
        // value survives re-validation.
        const deps = {
          ...contributorDeps(root),
          readIssues: async () => [
            { title: 'Maintainer-filed', source: 'GitHub issue #9010', dataClass: 'public' as const,
              authorAssociation: 'MEMBER',
              guidance: 'Reference "Fixes #9010" in the PR body so the issue closes on merge. See docs/CONTRIBUTE-WITH-AN-AGENT.md for the contribution flow.' },
            { title: 'Community-filed', source: 'GitHub issue #9011', dataClass: 'public' as const,
              authorAssociation: 'NONE',
              guidance: 'Reference "Fixes #9011" in the PR body so the issue closes on merge. See docs/CONTRIBUTE-WITH-AN-AGENT.md for the contribution flow.' },
          ],
        };
        const { code, report } = await runContributor(['--contributor', '--json'], deps);
        expect(code).toBe(0);
        expect(report.items.find(i => i.ref === 'GitHub issue #9010')).toMatchObject({ authorAssociation: 'MEMBER' });
        expect(report.items.find(i => i.ref === 'GitHub issue #9011')).toMatchObject({ authorAssociation: 'NONE' });
        // Checkout-local items never carry tracker provenance — even a
        // hand-built candidate smuggling the field in emits nothing, and a
        // value outside GitHub's documented vocabulary emits nothing either.
        for (const item of report.items.filter(i => i.kind !== 'issue')) {
          expect(item).not.toHaveProperty('authorAssociation');
        }
        const smuggledLocal = supplyContributorItems([{ title: 'Roadmap work', source: 'ROADMAP.md:2', authorAssociation: 'OWNER' }], 5);
        expect(smuggledLocal[0]).not.toHaveProperty('authorAssociation');
        const smuggledValue = supplyContributorItems([{ title: 'Issue work', source: 'GitHub issue #1', authorAssociation: 'bogus' }], 5);
        expect(smuggledValue[0]).not.toHaveProperty('authorAssociation');
        const out: string[] = [];
        vi.spyOn(console, 'log').mockImplementation((s: string) => { out.push(s); });
        expect(await cmdFleetSupplyWork(['--contributor'], deps)).toBe(0);
        const text = out.join('\n');
        // One line per issue item carrying a validated association; the
        // checkout-local items print none.
        expect(text.match(/author association:/g)).toHaveLength(2);
        expect(text).toContain('author association: MEMBER');
        expect(text).toContain('author association: NONE');
      } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it('carries the issue reaction total onto contributor items in JSON and text', async () => {
      const root = mkdtempSync(join(tmpdir(), 'supply-runs-'));
      try {
        // The community-interest half of the trust signals: how many people
        // reacted to the report rides the item beside the vetting and
        // provenance marks — the "votes as evidence" docs/COMMUNITY.md
        // names when deciding what to work on. Only issue items can carry
        // it, and only a validated count survives re-validation; text mode
        // prints the count only when positive, since zero reactions is the
        // unremarkable default.
        const deps = {
          ...contributorDeps(root),
          readIssues: async () => [
            { title: 'Wanted issue', source: 'GitHub issue #9020', dataClass: 'public' as const,
              reactionCount: 7,
              guidance: 'Reference "Fixes #9020" in the PR body so the issue closes on merge. See docs/CONTRIBUTE-WITH-AN-AGENT.md for the contribution flow.' },
            { title: 'Unloved issue', source: 'GitHub issue #9021', dataClass: 'public' as const,
              reactionCount: 0,
              guidance: 'Reference "Fixes #9021" in the PR body so the issue closes on merge. See docs/CONTRIBUTE-WITH-AN-AGENT.md for the contribution flow.' },
          ],
        };
        const { code, report } = await runContributor(['--contributor', '--json'], deps);
        expect(code).toBe(0);
        expect(report.items.find(i => i.ref === 'GitHub issue #9020')).toMatchObject({ reactionCount: 7 });
        // A validated zero is real tracker data and stays in the JSON.
        expect(report.items.find(i => i.ref === 'GitHub issue #9021')).toMatchObject({ reactionCount: 0 });
        // Checkout-local items never carry tracker reactions — even a
        // hand-built candidate smuggling the field in emits nothing, and a
        // malformed count emits nothing either.
        for (const item of report.items.filter(i => i.kind !== 'issue')) {
          expect(item).not.toHaveProperty('reactionCount');
        }
        const smuggledLocal = supplyContributorItems([{ title: 'Roadmap work', source: 'ROADMAP.md:2', reactionCount: 9 }], 5);
        expect(smuggledLocal[0]).not.toHaveProperty('reactionCount');
        const smuggledValue = supplyContributorItems([{ title: 'Issue work', source: 'GitHub issue #1', reactionCount: -3 }], 5);
        expect(smuggledValue[0]).not.toHaveProperty('reactionCount');
        const out: string[] = [];
        vi.spyOn(console, 'log').mockImplementation((s: string) => { out.push(s); });
        expect(await cmdFleetSupplyWork(['--contributor'], deps)).toBe(0);
        const text = out.join('\n');
        // The positive count prints once inside the activity line; the
        // verified zero stays silent — it is the unremarkable default.
        expect(text.match(/7 reactions/g)).toHaveLength(1);
        expect(text).not.toContain('0 reactions');
      } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it('carries the issue body excerpt onto contributor items in JSON and text', async () => {
      const root = mkdtempSync(join(tmpdir(), 'supply-runs-'));
      try {
        // The ask itself rides the item: a contributor or their agent reads
        // the issue's opening without fetching the issue page first — the
        // friction the URL alone left in place. Only issue items can carry
        // it, and only a bounded cleaned string survives re-validation.
        const deps = {
          ...contributorDeps(root),
          readIssues: async () => [
            { title: 'Documented ask', source: 'GitHub issue #9030', dataClass: 'public' as const,
              excerpt: 'Please document the fleet supply report flags.\n\nAcceptance: docs updated.',
              guidance: 'Reference "Fixes #9030" in the PR body so the issue closes on merge. See docs/CONTRIBUTE-WITH-AN-AGENT.md for the contribution flow.' },
            { title: 'No body', source: 'GitHub issue #9031', dataClass: 'public' as const,
              guidance: 'Reference "Fixes #9031" in the PR body so the issue closes on merge. See docs/CONTRIBUTE-WITH-AN-AGENT.md for the contribution flow.' },
          ],
        };
        const { code, report } = await runContributor(['--contributor', '--json'], deps);
        expect(code).toBe(0);
        // Whitespace flattens to one line on the emitted item.
        expect(report.items.find(i => i.ref === 'GitHub issue #9030')).toMatchObject({
          excerpt: 'Please document the fleet supply report flags. Acceptance: docs updated.',
        });
        expect(report.items.find(i => i.ref === 'GitHub issue #9031')).not.toHaveProperty('excerpt');
        // Checkout-local items never carry tracker body text — even a
        // hand-built candidate smuggling the field in emits nothing, an
        // oversized one re-bounds to the same 280+ellipsis shape the scan
        // applies, and a non-string one emits nothing either.
        for (const item of report.items.filter(i => i.kind !== 'issue')) {
          expect(item).not.toHaveProperty('excerpt');
        }
        const smuggledLocal = supplyContributorItems([{ title: 'Roadmap work', source: 'ROADMAP.md:2', excerpt: 'secret plan' }], 5);
        expect(smuggledLocal[0]).not.toHaveProperty('excerpt');
        const smuggledLong = supplyContributorItems([{ title: 'Issue work', source: 'GitHub issue #1', excerpt: 'z'.repeat(500) }], 5);
        expect(smuggledLong[0]!.excerpt).toBe(`${'z'.repeat(280)}…`);
        const smuggledBad = supplyContributorItems([{ title: 'Issue work', source: 'GitHub issue #2', excerpt: 12 as unknown as string }], 5);
        expect(smuggledBad[0]).not.toHaveProperty('excerpt');
        const out: string[] = [];
        vi.spyOn(console, 'log').mockImplementation((s: string) => { out.push(s); });
        expect(await cmdFleetSupplyWork(['--contributor'], deps)).toBe(0);
        const text = out.join('\n');
        // The flattened opening prints once under its issue's URL; the
        // body-less item prints none.
        expect(text.match(/Please document the fleet supply report flags\./g)).toHaveLength(1);
        expect(text).toContain('Acceptance: docs updated.');
      } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it('lists good-first-issue items first and names the ranking in text mode', async () => {
      const root = mkdtempSync(join(tmpdir(), 'supply-runs-'));
      try {
        // Scan order puts the maintainer's start-here mark behind general
        // starter work; the emitted page promotes it so a first-time
        // contributor's first pick is the small, well-scoped item. Every
        // other item keeps scan order behind the promoted tier.
        const guidanceFor = (n: number) => `Reference "Fixes #${n}" in the PR body so the issue closes on merge. See docs/CONTRIBUTE-WITH-AN-AGENT.md for the contribution flow.`;
        const deps = {
          ...contributorDeps(root),
          readIssues: async () => [
            { title: 'General starter', source: 'GitHub issue #9002', dataClass: 'public' as const, labels: ['agent-ready'], guidance: guidanceFor(9002) },
            { title: 'Small first win', source: 'GitHub issue #9001', dataClass: 'public' as const, labels: ['good first issue'], guidance: guidanceFor(9001) },
          ],
        };
        const { code, report } = await runContributor(['--contributor', '--json'], deps);
        expect(code).toBe(0);
        expect(report.items.map(i => i.ref)).toEqual([
          'GitHub issue #9001', 'GitHub issue #9002', 'ROADMAP.md:4', 'src/core/x.ts:9',
        ]);
        const out: string[] = [];
        vi.spyOn(console, 'log').mockImplementation((s: string) => { out.push(s); });
        expect(await cmdFleetSupplyWork(['--contributor'], deps)).toBe(0);
        const text = out.join('\n');
        expect(text).toContain('Items labelled "good first issue" list first');
        expect(text.indexOf('GitHub issue #9001')).toBeLessThan(text.indexOf('GitHub issue #9002'));
      } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it('marks issues an open pull request already closes as in-flight', async () => {
      const root = mkdtempSync(join(tmpdir(), 'supply-runs-'));
      try {
        const { code, report } = await runContributor(['--contributor', '--json'], {
          ...contributorDeps(root),
          readPrRefs: async () => ({ scanned: 3, refs: new Map<number, readonly number[]>([[8585, [12002, 12001]]]) }),
        });
        expect(code).toBe(0);
        expect(report.sources.prs).toEqual({ status: 'ok', count: 3 });
        // Only the emitted page's issues join the refs, and the report sorts
        // the PR numbers so the mark reads the same on every run.
        expect(report.inFlight).toEqual([{ issue: 8585, prs: [12001, 12002] }]);
        // The mark is additive: items, sources and counts are unchanged.
        expect(report.emitted).toBe(4);
        expect(report.items[0]).toMatchObject({ kind: 'issue', ref: 'GitHub issue #8585' });
      } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it('carries the claiming pull requests\' freshest update on in-flight marks', async () => {
      const root = mkdtempSync(join(tmpdir(), 'supply-runs-'));
      try {
        const { code, report } = await runContributor(['--contributor', '--json'], {
          ...contributorDeps(root),
          readPrRefs: async () => ({ scanned: 2, refs: new Map<number, readonly number[]>([[8585, [12001, 12002]]]),
            claimActivity: new Map<number, string>([[8585, '2026-11-20T10:00:00Z']]) }),
        });
        expect(code).toBe(0);
        // The claim's verified last-activity date rides the mark: a live
        // claim to check carefully and a possibly abandoned one stop
        // reading identically — the freshness half of "check before
        // starting duplicate work".
        expect(report.inFlight).toEqual([{ issue: 8585, prs: [12001, 12002], claimActivity: '2026-11-20T10:00:00Z' }]);
      } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it('prints the in-flight mark with its pull request links in text mode', async () => {
      const root = mkdtempSync(join(tmpdir(), 'supply-runs-'));
      try {
        const out: string[] = [];
        vi.spyOn(console, 'log').mockImplementation((s: string) => { out.push(s); });
        expect(await cmdFleetSupplyWork(['--contributor', '--n', '4'], {
          ...contributorDeps(root),
          readPrRefs: async () => ({ scanned: 1, refs: new Map<number, readonly number[]>([[8585, [12001]]]),
            claimActivity: new Map<number, string>([[8585, '2026-11-20T10:00:00Z']]) }),
        })).toBe(0);
        const text = out.join('\n');
        // The claim's verified last-activity date rides the mark as a
        // parenthetical — the freshness half of "check before duplicate work".
        expect(text).toContain('in flight: PR #12001 https://github.com/ashlrai/phantom/pull/12001 (claim activity 2026-11-20)');
        expect(text).toContain('check it before starting duplicate work');
        // The unclaimed issue and the checkout-local items carry no mark.
        const blocks = text.split('\n').filter(l => l.includes('in flight:'));
        expect(blocks).toHaveLength(1);
      } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it('reports the PR source unknown and marks nothing when the scan fails', async () => {
      const root = mkdtempSync(join(tmpdir(), 'supply-runs-'));
      try {
        const { code, report } = await runContributor(['--contributor', '--json'], {
          ...contributorDeps(root),
          readPrRefs: async () => { throw new Error('github unavailable'); },
        });
        expect(code).toBe(0);
        // An unverifiable in-flight check is unknown, never a guessed empty:
        // the items still list, the source says it could not look — and it
        // names what would let the GitHub scan read, since a bare "unknown"
        // leaves a fresh machine guessing broken-versus-empty.
        expect(report.sources.prs).toMatchObject({ status: 'unknown', count: null });
        expect(report.sources.prs.fix).toContain('gh auth login');
        expect(report.inFlight).toEqual([]);
        expect(report.emitted).toBe(4);
      } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it('marks issues a merged pull request referenced as mergedRefs', async () => {
      const root = mkdtempSync(join(tmpdir(), 'supply-runs-'));
      try {
        const seen: number[] = [];
        const { code, report } = await runContributor(['--contributor', '--json'], {
          ...contributorDeps(root),
          readMergedRefs: async (issue: number) => {
            seen.push(issue);
            return issue === 8585 ? { refs: [12099, 12100], truncated: false } : { refs: [], truncated: false };
          },
        });
        expect(code).toBe(0);
        // Every issue candidate's timeline is read — the ranking needs the
        // landed verdict before the page bound; the roadmap and todo items
        // have no issue number to check.
        expect(seen.sort()).toEqual([8582, 8585]);
        expect(report.sources.timelines).toEqual({ status: 'ok', count: 2 });
        expect(report.mergedRefs).toEqual([{ issue: 8585, prs: [12099, 12100] }]);
        // The mark is additive: items, sources and counts are unchanged.
        expect(report.emitted).toBe(4);
        expect(report.inFlight).toEqual([]);
      } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it('ranks possibly-landed issues behind verified-clean supply, landed starter last', async () => {
      const root = mkdtempSync(join(tmpdir(), 'supply-runs-'));
      try {
        // The same landed-work demotion --lane applies to READY lines: an
        // issue a merged pull request referenced may be partly or fully on
        // master, so it trails every verified-clean item — and the
        // maintainer's 'good first issue' mark never lets it outrank clean
        // ordinary work. Nothing drops: it still emits, last, with its
        // per-item merged-PR caveat.
        const issue = (n: number, title: string, labels?: string[]) => ({
          title, source: `GitHub issue #${n}`, dataClass: 'public' as const,
          ...(labels === undefined ? {} : { labels }),
          guidance: `Reference "Fixes #${n}" in the PR body so the issue closes on merge. See docs/CONTRIBUTE-WITH-AN-AGENT.md for the contribution flow.`,
        });
        const { code, report } = await runContributor(['--contributor', '--json'], {
          ...contributorDeps(root),
          readIssues: async () => [
            issue(7001, 'Landed starter work', ['good first issue']),
            issue(7002, 'Clean ordinary work'),
            issue(7003, 'Clean starter work', ['good first issue']),
          ],
          readMergedRefs: async (n: number) => n === 7001 ? { refs: [9001], truncated: false } : { refs: [], truncated: false },
        });
        expect(code).toBe(0);
        // Clean tier keeps starter-first order, then the landed tier does
        // too — the landed starter leads nothing: clean starter, clean
        // ordinary, checkout-local scan order, then the landed item last.
        expect(report.items.map(i => i.ref)).toEqual([
          'GitHub issue #7003', 'GitHub issue #7002', 'ROADMAP.md:4', 'src/core/x.ts:9', 'GitHub issue #7001',
        ]);
        expect(report.mergedRefs).toEqual([{ issue: 7001, prs: [9001] }]);
        expect(report.mergedRefsUnknown).toEqual([]);
        expect(report.sources.timelines).toEqual({ status: 'ok', count: 3 });
      } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it('ranks tracker-flagged issues behind clean and landed supply, flagged+landed last', async () => {
      const root = mkdtempSync(join(tmpdir(), 'supply-runs-'));
      try {
        // The same vetting demotion --lane applies to READY lines: an issue
        // the tracker assigned, locked, triage-held or labelled
        // not-workable may be owned, frozen, not ready or already judged
        // unpickable — possibly-stale marks, so flagged items demote
        // rather than drop, trailing even possibly-landed supply, and the
        // 'good first issue' promotion composes inside the flagged tier:
        // a flagged starter leads the flagged block but never outranks
        // cleaner ordinary work.
        const issue = (n: number, title: string, labels?: string[]) => ({
          title, source: `GitHub issue #${n}`, dataClass: 'public' as const,
          ...(labels === undefined ? {} : { labels }),
          guidance: `Reference "Fixes #${n}" in the PR body so the issue closes on merge. See docs/CONTRIBUTE-WITH-AN-AGENT.md for the contribution flow.`,
        });
        const { code, report } = await runContributor(['--contributor', '--json'], {
          ...contributorDeps(root),
          readIssues: async () => [
            issue(7501, 'Flagged starter work', ['good first issue', 'wontfix']),
            issue(7502, 'Landed starter work', ['good first issue']),
            issue(7503, 'Clean starter work', ['good first issue']),
            issue(7504, 'Clean ordinary work'),
            issue(7505, 'Landed ordinary work'),
            issue(7506, 'Held ordinary work', ['needs-info']),
            issue(7507, 'Flagged and landed work', ['duplicate']),
          ],
          readMergedRefs: async (n: number) =>
            n === 7502 ? { refs: [9602], truncated: false }
              : n === 7505 ? { refs: [9605], truncated: false }
                : n === 7507 ? { refs: [9607], truncated: false }
                  : { refs: [], truncated: false },
        });
        expect(code).toBe(0);
        // Clean tier keeps starter-first order, then landed, then flagged —
        // and a flagged+landed item lands in the flagged tier, never the
        // landed one: flagged starter, held ordinary, flagged+landed.
        expect(report.items.map(i => i.ref)).toEqual([
          'GitHub issue #7503', 'GitHub issue #7504', 'ROADMAP.md:4', 'src/core/x.ts:9',
          'GitHub issue #7502', 'GitHub issue #7505',
          'GitHub issue #7501', 'GitHub issue #7506', 'GitHub issue #7507',
        ]);
        // The flagged items still emit — demoted, never dropped — each
        // carrying the marks that placed it in the tier.
        expect(report.items.find(i => i.ref === 'GitHub issue #7501')).toMatchObject({
          goodFirstIssue: true, notWorkable: ['wontfix'],
        });
        expect(report.items.find(i => i.ref === 'GitHub issue #7501')).not.toHaveProperty('landedRefs');
        expect(report.items.find(i => i.ref === 'GitHub issue #7506')).toMatchObject({ triageHold: ['needs-info'] });
        // The flagged+landed item sits in the flagged tier and carries both
        // marks: the vetting doubt outranks the landed evidence.
        expect(report.items.find(i => i.ref === 'GitHub issue #7507')).toMatchObject({
          notWorkable: ['duplicate'], landedRefs: [9607],
        });
        // The report's flagged names every checked flagged issue sorted by
        // issue, in the same field vocabulary the items carry — including
        // the landed one, whose tier membership the marks decided.
        expect(report.flagged).toEqual([
          { issue: 7501, notWorkable: ['wontfix'] },
          { issue: 7506, triageHold: ['needs-info'] },
          { issue: 7507, notWorkable: ['duplicate'] },
        ]);
        expect(report.mergedRefs).toEqual([
          { issue: 7502, prs: [9602] }, { issue: 7505, prs: [9605] }, { issue: 7507, prs: [9607] },
        ]);
        expect(report.emitted).toBe(9);
        expect(report.available).toBe(9);
      } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it('keeps flagged issues the page bound kept off the list under flagged', async () => {
      const root = mkdtempSync(join(tmpdir(), 'supply-runs-'));
      try {
        // The vetting check covers every issue candidate, not only the
        // emitted page: a flagged issue ranked past --n never lists, but
        // its marks still report — the demotion's evidence stays
        // inspectable and an absent flagged entry still means
        // verified-clean.
        const issue = (n: number, title: string, extra?: object) => ({
          title, source: `GitHub issue #${n}`, dataClass: 'public' as const,
          ...(extra ?? {}),
          guidance: `Reference "Fixes #${n}" in the PR body so the issue closes on merge. See docs/CONTRIBUTE-WITH-AN-AGENT.md for the contribution flow.`,
        });
        const { code, report } = await runContributor(['--contributor', '--n', '3', '--json'], {
          ...contributorDeps(root),
          readIssues: async () => [
            issue(7601, 'First clean work'), issue(7602, 'Second clean work'),
            issue(7603, 'Assigned work', { assigned: true }),
            issue(7604, 'Held work', { labels: ['needs-triage'] }),
          ],
        });
        expect(code).toBe(0);
        expect(report.requested).toBe(3);
        expect(report.emitted).toBe(3);
        expect(report.available).toBe(6);
        // The clean tier fills the page — both flagged issues and the
        // checkout-local item wait behind it — but the flagged report
        // still names every checked marked issue.
        expect(report.items.map(i => i.ref)).toEqual([
          'GitHub issue #7601', 'GitHub issue #7602', 'ROADMAP.md:4',
        ]);
        expect(report.flagged).toEqual([
          { issue: 7603, assigned: true },
          { issue: 7604, triageHold: ['needs-triage'] },
        ]);
      } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it('prints the flagged demotion notice and makes no first-place claim for a flagged starter', async () => {
      const root = mkdtempSync(join(tmpdir(), 'supply-runs-'));
      try {
        const out: string[] = [];
        vi.spyOn(console, 'log').mockImplementation((s: string) => { out.push(s); });
        const issue = (n: number, title: string, labels?: string[]) => ({
          title, source: `GitHub issue #${n}`, dataClass: 'public' as const,
          ...(labels === undefined ? {} : { labels }),
          guidance: `Reference "Fixes #${n}" in the PR body so the issue closes on merge. See docs/CONTRIBUTE-WITH-AN-AGENT.md for the contribution flow.`,
        });
        const deps = {
          ...contributorDeps(root),
          readIssues: async () => [
            issue(7701, 'Flagged starter work', ['good first issue', 'wontfix']),
            issue(7702, 'Clean ordinary work'),
          ],
          readRoadmap: async () => [],
          readTodos: async () => [],
        };
        expect(await cmdFleetSupplyWork(['--contributor'], deps)).toBe(0);
        let text = out.join('\n');
        // The flagged item lists last with its marks, the demotion is named
        // once — and "list first" stays silent: the page's only starter
        // mark sits in the flagged tier, so claiming first place would
        // contradict the demotion printed beside it.
        expect(text.indexOf('GitHub issue #7702')).toBeLessThan(text.indexOf('GitHub issue #7701'));
        expect(text).toContain('Tracker-flagged supply ranks last, never dropped — 1 issue candidate carry vetting marks (assigned, locked, triage hold or not-workable labels): issue #7701 (not workable: wontfix).');
        expect(text.match(/Tracker-flagged supply ranks last/g)).toHaveLength(1);
        expect(text).not.toContain('list first');
        // A clean-tier starter beside the flagged one restores the claim:
        // it does lead the page.
        out.length = 0;
        expect(await cmdFleetSupplyWork(['--contributor'], {
          ...deps,
          readIssues: async () => [
            issue(7703, 'Clean starter work', ['good first issue']),
            issue(7701, 'Flagged starter work', ['good first issue', 'wontfix']),
            issue(7702, 'Clean ordinary work'),
          ],
        })).toBe(0);
        text = out.join('\n');
        expect(text).toContain('Items labelled "good first issue" list first');
        expect(text.indexOf('GitHub issue #7703')).toBeLessThan(text.indexOf('GitHub issue #7701'));
      } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it('keeps mergedRefs for landed issues the page bound kept off the list', async () => {
      const root = mkdtempSync(join(tmpdir(), 'supply-runs-'));
      try {
        // The timeline check covers every issue candidate, not only the
        // emitted page: a landed issue ranked past --n never lists, but its
        // merged references still report — the demotion's evidence stays
        // inspectable and an absent entry still means verified-clean.
        const issue = (n: number, title: string) => ({
          title, source: `GitHub issue #${n}`, dataClass: 'public' as const,
          guidance: `Reference "Fixes #${n}" in the PR body so the issue closes on merge. See docs/CONTRIBUTE-WITH-AN-AGENT.md for the contribution flow.`,
        });
        const { code, report } = await runContributor(['--contributor', '--n', '3', '--json'], {
          ...contributorDeps(root),
          readIssues: async () => [
            issue(7101, 'First clean work'), issue(7102, 'Second clean work'),
            issue(7103, 'Third clean work'), issue(7104, 'Landed work'),
          ],
          readMergedRefs: async (n: number) => n === 7104 ? { refs: [9100], truncated: false } : { refs: [], truncated: false },
        });
        expect(code).toBe(0);
        expect(report.requested).toBe(3);
        expect(report.emitted).toBe(3);
        expect(report.available).toBe(6);
        // The three clean issues fill the page; the landed issue and both
        // checkout-local items wait behind them — but the landed issue's
        // merged reference still reports.
        expect(report.items.map(i => i.ref)).toEqual([
          'GitHub issue #7101', 'GitHub issue #7102', 'GitHub issue #7103',
        ]);
        expect(report.mergedRefs).toEqual([{ issue: 7104, prs: [9100] }]);
      } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it('prints the landed ranking notice and per-item merged mark in text mode', async () => {
      const root = mkdtempSync(join(tmpdir(), 'supply-runs-'));
      try {
        const out: string[] = [];
        vi.spyOn(console, 'log').mockImplementation((s: string) => { out.push(s); });
        expect(await cmdFleetSupplyWork(['--contributor'], {
          ...contributorDeps(root),
          readIssues: async () => [
            { title: 'Landed work', source: 'GitHub issue #7201', dataClass: 'public' as const,
              guidance: 'Reference "Fixes #7201" in the PR body so the issue closes on merge. See docs/CONTRIBUTE-WITH-AN-AGENT.md for the contribution flow.' },
            { title: 'Clean work', source: 'GitHub issue #7202', dataClass: 'public' as const,
              guidance: 'Reference "Fixes #7202" in the PR body so the issue closes on merge. See docs/CONTRIBUTE-WITH-AN-AGENT.md for the contribution flow.' },
          ],
          readMergedRefs: async (n: number) => n === 7201 ? { refs: [9200], truncated: false } : { refs: [], truncated: false },
        })).toBe(0);
        const text = out.join('\n');
        // The landed item prints last with its per-item caveat, and the
        // footer names the demotion once — the same notice --lane prints.
        expect(text.indexOf('GitHub issue #7202')).toBeLessThan(text.indexOf('GitHub issue #7201'));
        expect(text).toContain('merged PR #9200 https://github.com/ashlrai/phantom/pull/9200 references this issue');
        expect(text).toContain('Possibly-landed work ranks last, never dropped — 1 issue candidate a merged pull request referenced: issue #7201 (PR 9200).');
      } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it('prints the starter ranking notice only when an unlanded item carries the mark', async () => {
      const root = mkdtempSync(join(tmpdir(), 'supply-runs-'));
      try {
        const out: string[] = [];
        vi.spyOn(console, 'log').mockImplementation((s: string) => { out.push(s); });
        const issue = (n: number, title: string, labels?: string[]) => ({
          title, source: `GitHub issue #${n}`, dataClass: 'public' as const,
          ...(labels === undefined ? {} : { labels }),
          guidance: `Reference "Fixes #${n}" in the PR body so the issue closes on merge. See docs/CONTRIBUTE-WITH-AN-AGENT.md for the contribution flow.`,
        });
        // The page's only marked item is landed: it lists last, so "list
        // first" would contradict the landed notice printed beside it —
        // the starter claim stays silent while the demotion still names
        // itself.
        expect(await cmdFleetSupplyWork(['--contributor'], {
          ...contributorDeps(root),
          readIssues: async () => [
            issue(7401, 'Landed starter work', ['good first issue']),
            issue(7402, 'Clean ordinary work'),
          ],
          readRoadmap: async () => [],
          readTodos: async () => [],
          readMergedRefs: async (n: number) => n === 7401 ? { refs: [9400], truncated: false } : { refs: [], truncated: false },
        })).toBe(0);
        let text = out.join('\n');
        expect(text).not.toContain('list first');
        expect(text).toContain('Possibly-landed work ranks last');
        // A clean-tier marked item beside the landed one restores the
        // claim: it does lead the page.
        out.length = 0;
        expect(await cmdFleetSupplyWork(['--contributor'], {
          ...contributorDeps(root),
          readIssues: async () => [
            issue(7403, 'Clean starter work', ['good first issue']),
            issue(7401, 'Landed starter work', ['good first issue']),
            issue(7402, 'Clean ordinary work'),
          ],
          readRoadmap: async () => [],
          readTodos: async () => [],
          readMergedRefs: async (n: number) => n === 7401 ? { refs: [9400], truncated: false } : { refs: [], truncated: false },
        })).toBe(0);
        text = out.join('\n');
        expect(text).toContain('Items labelled "good first issue" list first');
        expect(text.indexOf('GitHub issue #7403')).toBeLessThan(text.indexOf('GitHub issue #7401'));
      } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it('prints the incomplete-check notice covering every unchecked candidate', async () => {
      const root = mkdtempSync(join(tmpdir(), 'supply-runs-'));
      try {
        const out: string[] = [];
        vi.spyOn(console, 'log').mockImplementation((s: string) => { out.push(s); });
        const issue = (n: number, title: string) => ({
          title, source: `GitHub issue #${n}`, dataClass: 'public' as const,
          guidance: `Reference "Fixes #${n}" in the PR body so the issue closes on merge. See docs/CONTRIBUTE-WITH-AN-AGENT.md for the contribution flow.`,
        });
        expect(await cmdFleetSupplyWork(['--contributor', '--n', '3'], {
          ...contributorDeps(root),
          readIssues: async () => [
            issue(7301, 'First clean work'), issue(7302, 'Second clean work'),
            issue(7303, 'Third clean work'), issue(7304, 'Unchecked work'),
          ],
          // #7304's timeline read fails — it ranks fourth in the clean tier,
          // so the page bound keeps it off the list, but its unchecked
          // verdict still reports: an absent mark is an unrun check, never
          // verified-clean.
          readMergedRefs: async (n: number) => n === 7304 ? null : { refs: [], truncated: false },
        })).toBe(0);
        const text = out.join('\n');
        expect(text).toContain('The merged-reference check did not complete for 1 issue candidate');
        expect(text).toContain('the per-item caveats name which listed items are affected');
        // No listed item carries the per-item caveat — the unchecked issue
        // never emitted, so only the footer names the coverage gap.
        expect(text).not.toContain('merged-refs unknown:');
      } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it('prints the mergedRefs mark with its pull request links in text mode', async () => {
      const root = mkdtempSync(join(tmpdir(), 'supply-runs-'));
      try {
        const out: string[] = [];
        vi.spyOn(console, 'log').mockImplementation((s: string) => { out.push(s); });
        expect(await cmdFleetSupplyWork(['--contributor', '--n', '4'], {
          ...contributorDeps(root),
          readMergedRefs: async (issue: number) => issue === 8582 ? { refs: [8634], truncated: false } : { refs: [], truncated: false },
        })).toBe(0);
        const text = out.join('\n');
        expect(text).toContain('merged PR #8634 https://github.com/ashlrai/phantom/pull/8634 references this issue');
        expect(text).toContain('verify the acceptance criteria before starting');
        // Only the referenced issue carries the mark.
        const blocks = text.split('\n').filter(l => l.includes('references this issue'));
        expect(blocks).toHaveLength(1);
      } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it('prints the merged-refs unknown caveat under only the items whose timeline read failed', async () => {
      const root = mkdtempSync(join(tmpdir(), 'supply-runs-'));
      try {
        const out: string[] = [];
        vi.spyOn(console, 'log').mockImplementation((s: string) => { out.push(s); });
        expect(await cmdFleetSupplyWork(['--contributor', '--n', '4'], {
          ...contributorDeps(root),
          readMergedRefs: async (issue: number) => issue === 8585 ? null : { refs: [], truncated: false },
        })).toBe(0);
        const text = out.join('\n');
        // 8585's timeline failed so its item carries the caveat; 8582's read
        // succeeded with no merged refs, so its item prints no mark at all —
        // an absent mark there is verified-clean, not unknown.
        const caveats = text.split('\n').filter(l => l.includes('merged-refs unknown'));
        expect(caveats).toHaveLength(1);
        expect(caveats[0]).toContain('check master before starting');
        // The one completed read still reports ok — flagged partial, since
        // the mergedRefs marks it produced are a lower bound on the
        // references that exist — and the source block names the doubt.
        expect(text).toContain('timelines: 1 (partial)');
        expect(text).toContain('merged and unmerged PR marks are a lower bound');
        const item8585 = text.indexOf('GitHub issue #8585');
        const item8582 = text.indexOf('GitHub issue #8582');
        const caveatAt = text.indexOf('merged-refs unknown');
        expect(item8585).toBeGreaterThanOrEqual(0);
        expect(caveatAt).toBeGreaterThan(item8585);
        expect(caveatAt).toBeLessThan(item8582);
      } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it('reports the timeline source unknown and marks nothing when every read fails', async () => {
      const root = mkdtempSync(join(tmpdir(), 'supply-runs-'));
      try {
        const { code, report } = await runContributor(['--contributor', '--json'], {
          ...contributorDeps(root),
          readMergedRefs: async () => null,
        });
        expect(code).toBe(0);
        // An unverifiable landed-work check is unknown, never a guessed
        // "nothing merged": the items still list, the source says it could
        // not look, no item carries a mark it cannot prove, and every issue
        // whose timeline failed is named so an absent mergedRefs entry is
        // never mistaken for a verified-clean one. The source also names
        // what would let the GitHub timeline scan read.
        expect(report.sources.timelines).toMatchObject({ status: 'unknown', count: null });
        expect(report.sources.timelines.fix).toContain('gh auth login');
        expect(report.mergedRefs).toEqual([]);
        expect(report.mergedRefsUnknown).toEqual([8582, 8585]);
        expect(report.emitted).toBe(4);
      } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it('keeps the timeline source ok with the real count when only some reads fail', async () => {
      const root = mkdtempSync(join(tmpdir(), 'supply-runs-'));
      try {
        const { code, report } = await runContributor(['--contributor', '--json'], {
          ...contributorDeps(root),
          readMergedRefs: async (issue: number) => issue === 8585 ? null : { refs: [777], truncated: false },
        });
        expect(code).toBe(0);
        // 8585's read failed so it cannot be marked — and it is named under
        // mergedRefsUnknown, since an absent mergedRefs entry for it is an
        // unrun check, not a verified-clean one; 8582's succeeded and
        // carries its merged reference. The count reports completed reads,
        // not success-per-issue — and partial marks the coverage gap, since
        // the mergedRefs set is a lower bound on the references that exist.
        expect(report.sources.timelines).toEqual({ status: 'ok', count: 1, partial: true });
        expect(report.mergedRefs).toEqual([{ issue: 8582, prs: [777] }]);
        expect(report.mergedRefsUnknown).toEqual([8585]);
      } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it('marks a page-bound-truncated timeline as partial mergedRefs and names it unknown', async () => {
      const root = mkdtempSync(join(tmpdir(), 'supply-runs-'));
      try {
        const { code, report } = await runContributor(['--contributor', '--json'], {
          ...contributorDeps(root),
          readMergedRefs: async (issue: number) => issue === 8585
            ? { refs: [12099], truncated: true }
            : { refs: [], truncated: false },
        });
        expect(code).toBe(0);
        // The walk found a real merged reference inside the bound, so it
        // marks — flagged truncated — but pages past the bound were never
        // read, so the issue joins mergedRefsUnknown like an unreadable one:
        // the found set is a lower bound, never the whole reference set.
        // The read still returned, so the source count stays honest — and
        // partial marks that the marks derived from it are lower bounds.
        expect(report.mergedRefs).toEqual([{ issue: 8585, prs: [12099], truncated: true }]);
        expect(report.mergedRefsUnknown).toEqual([8585]);
        expect(report.sources.timelines).toEqual({ status: 'ok', count: 2, partial: true });
      } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it('names a ref-less truncated timeline under mergedRefsUnknown without a mergedRefs entry', async () => {
      const root = mkdtempSync(join(tmpdir(), 'supply-runs-'));
      try {
        const { code, report } = await runContributor(['--contributor', '--json'], {
          ...contributorDeps(root),
          readMergedRefs: async (issue: number) => issue === 8582
            ? { refs: [], truncated: true }
            : { refs: [], truncated: false },
        });
        expect(code).toBe(0);
        // Finding nothing inside the bound is not verified-clean: the
        // truncated walk never read the pages that could hold a reference,
        // so the issue carries no mark and is named unknown.
        expect(report.mergedRefs).toEqual([]);
        expect(report.mergedRefsUnknown).toEqual([8582]);
      } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it('prints the partial mark and the unknown caveat for a truncated timeline', async () => {
      const root = mkdtempSync(join(tmpdir(), 'supply-runs-'));
      try {
        const out: string[] = [];
        vi.spyOn(console, 'log').mockImplementation((s: string) => { out.push(s); });
        expect(await cmdFleetSupplyWork(['--contributor', '--n', '4'], {
          ...contributorDeps(root),
          readMergedRefs: async (issue: number) => issue === 8585
            ? { refs: [12099], truncated: true }
            : { refs: [], truncated: false },
        })).toBe(0);
        const text = out.join('\n');
        // The mark admits its bound, and the caveat keeps the landed-work
        // verdict open — the contributor checks master either way.
        expect(text).toContain('references this issue (partial — the timeline check hit its page bound)');
        expect(text.match(/merged-refs unknown/g)).toHaveLength(1);
        expect(text).toContain('check master before starting');
        // Both reads returned so the source reports ok — flagged partial,
        // since the found references are a lower bound on what exists.
        expect(text).toContain('timelines: 2 (partial)');
        expect(text).toContain('merged and unmerged PR marks are a lower bound');
      } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it('repeats the in-flight claim marks on the emitted items themselves', async () => {
      const root = mkdtempSync(join(tmpdir(), 'supply-runs-'));
      try {
        const { code, report } = await runContributor(['--contributor', '--json'], {
          ...contributorDeps(root),
          readPrRefs: async () => ({ scanned: 2, refs: new Map<number, readonly number[]>([[8585, [12002, 12001]]]),
            claimActivity: new Map<number, string>([[8585, '2026-11-20T10:00:00Z']]) }),
        });
        expect(code).toBe(0);
        // The claim evidence the report's inFlight entry carries keyed by
        // issue number now rides the item itself: a --json consumer picking
        // work straight off `items` need not parse `ref` back into a number
        // and join the report array to learn the issue is claimed — the
        // same marks text mode prints inline. The PR numbers arrive sorted
        // exactly like the report entry's `prs`.
        const claimed = report.items.find(i => i.ref === 'GitHub issue #8585');
        expect(claimed).toMatchObject({ inFlightPrs: [12001, 12002], claimActivity: '2026-11-20T10:00:00Z' });
        // The unclaimed issue and the checkout-local items carry no claim
        // marks — absent stays absent, never an empty list.
        for (const item of report.items.filter(i => i !== claimed)) {
          expect(item).not.toHaveProperty('inFlightPrs');
          expect(item).not.toHaveProperty('claimActivity');
        }
      } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it('repeats the landed-work and check-unknown marks on the emitted items', async () => {
      const root = mkdtempSync(join(tmpdir(), 'supply-runs-'));
      try {
        const { code, report } = await runContributor(['--contributor', '--json'], {
          ...contributorDeps(root),
          readMergedRefs: async (issue: number) => {
            if (issue === 8585) return { refs: [12099], truncated: true };
            if (issue === 8582) return null;
            return { refs: [], truncated: false };
          },
        });
        expect(code).toBe(0);
        // 8585's walk found a merged reference inside its bound but hit the
        // page bound, so the item carries the lower-bound refs AND the
        // unknown mark — an absent landedRefs beside mergedRefsUnknown is
        // an unrun check, never verified-clean. 8582's timeline could not
        // be read at all, so it carries only the unknown mark. The clean
        // reads found no references, so 8585's sibling and every
        // checkout-local item carry neither field.
        const byRef = new Map(report.items.map(i => [i.ref, i]));
        expect(byRef.get('GitHub issue #8585')).toMatchObject({ landedRefs: [12099], mergedRefsUnknown: true });
        expect(byRef.get('GitHub issue #8582')).toMatchObject({ mergedRefsUnknown: true });
        expect(byRef.get('GitHub issue #8582')).not.toHaveProperty('landedRefs');
        for (const ref of ['ROADMAP.md:4', 'src/core/x.ts:9']) {
          expect(byRef.get(ref)).not.toHaveProperty('landedRefs');
          expect(byRef.get(ref)).not.toHaveProperty('mergedRefsUnknown');
        }
      } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it('marks issues a closed-unmerged pull request referenced as unmergedRefs, never demoting', async () => {
      const root = mkdtempSync(join(tmpdir(), 'supply-runs-'));
      try {
        const { code, report } = await runContributor(['--contributor', '--json'], {
          ...contributorDeps(root),
          readMergedRefs: async (issue: number) => issue === 8585
            ? { refs: [], truncated: false, unmerged: [8587] }
            : { refs: [], truncated: false },
        });
        expect(code).toBe(0);
        // The report names the attempt under unmergedRefs in the same
        // {issue, prs} shape mergedRefs keeps, sorted by issue — and the
        // item repeats it so a --json consumer need not join the array.
        expect(report.unmergedRefs).toEqual([{ issue: 8585, prs: [8587] }]);
        const item = report.items.find(i => i.ref === 'GitHub issue #8585');
        expect(item).toMatchObject({ unmergedRefs: [8587] });
        // A prior attempt that landed nothing is check-first evidence, not
        // a landed verdict: the item keeps its clean-tier position ahead of
        // the landed tier, carries no landedRefs, and nothing demotes.
        expect(item).not.toHaveProperty('landedRefs');
        expect(report.items.map(i => i.ref)).toEqual([
          'GitHub issue #8585', 'GitHub issue #8582', 'ROADMAP.md:4', 'src/core/x.ts:9',
        ]);
        expect(report.mergedRefs).toEqual([]);
        expect(report.mergedRefsUnknown).toEqual([]);
        // The unmerged half never feeds the unknown list: the timeline read
        // completed, so the attempt evidence is verified, not a lower bound.
        for (const other of report.items.filter(i => i !== item)) {
          expect(other).not.toHaveProperty('unmergedRefs');
        }
      } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it('carries merged and unmerged marks together when an issue saw both outcomes', async () => {
      const root = mkdtempSync(join(tmpdir(), 'supply-runs-'));
      try {
        const { code, report } = await runContributor(['--contributor', '--json'], {
          ...contributorDeps(root),
          readMergedRefs: async (issue: number) => issue === 8585
            ? { refs: [12099], truncated: false, unmerged: [8587, 8588] }
            : { refs: [], truncated: false },
        });
        expect(code).toBe(0);
        // The two outcomes are independent evidence: the landed half still
        // demotes and marks landedRefs, the attempts mark unmergedRefs
        // beside it — a contributor sees both the possibly-landed work and
        // the prior attempts that did not land.
        expect(report.mergedRefs).toEqual([{ issue: 8585, prs: [12099] }]);
        expect(report.unmergedRefs).toEqual([{ issue: 8585, prs: [8587, 8588] }]);
        const item = report.items.find(i => i.ref === 'GitHub issue #8585');
        expect(item).toMatchObject({ landedRefs: [12099], unmergedRefs: [8587, 8588] });
        // The landed tier still applies: the item emits last.
        expect(report.items.map(i => i.ref)).toEqual([
          'GitHub issue #8582', 'ROADMAP.md:4', 'src/core/x.ts:9', 'GitHub issue #8585',
        ]);
      } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it('flags a truncated unmerged walk as partial evidence in the report', async () => {
      const root = mkdtempSync(join(tmpdir(), 'supply-runs-'));
      try {
        const { code, report } = await runContributor(['--contributor', '--json'], {
          ...contributorDeps(root),
          readMergedRefs: async (issue: number) => issue === 8582
            ? { refs: [], truncated: true, unmerged: [8700] }
            : { refs: [], truncated: false },
        });
        expect(code).toBe(0);
        // The walk hit its page bound after finding the attempt: the found
        // set is a lower bound, so the entry carries truncated and the
        // issue joins mergedRefsUnknown — the same coverage honesty the
        // merged half keeps, since pages past the bound were never read.
        expect(report.unmergedRefs).toEqual([{ issue: 8582, prs: [8700], truncated: true }]);
        expect(report.mergedRefsUnknown).toEqual([8582]);
        expect(report.sources.timelines).toEqual({ status: 'ok', count: 2, partial: true });
      } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it('prints the closed-unmerged mark and summary notice in text mode', async () => {
      const root = mkdtempSync(join(tmpdir(), 'supply-runs-'));
      try {
        const out: string[] = [];
        vi.spyOn(console, 'log').mockImplementation((s: string) => { out.push(s); });
        expect(await cmdFleetSupplyWork(['--contributor', '--n', '4'], {
          ...contributorDeps(root),
          readMergedRefs: async (issue: number) => issue === 8585
            ? { refs: [], truncated: false, unmerged: [8587] }
            : { refs: [], truncated: false },
        })).toBe(0);
        const text = out.join('\n');
        // The per-item line names the attempt and its PR link, and warns the
        // work may have landed another way or been rejected — check-first,
        // never a landed verdict.
        expect(text).toContain('unmerged PR #8587 https://github.com/ashlrai/phantom/pull/8587 referenced this issue but closed without merging');
        expect(text).toContain('a prior attempt; check whether the work landed another way or was rejected before starting');
        // Only the attempted issue carries the per-item line — the summary
        // notice names it once more in different wording below.
        const blocks = text.split('\n').filter(l => l.includes('referenced this issue but closed without merging'));
        expect(blocks).toHaveLength(1);
      } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it('names the prior-attempt summary once in text mode', async () => {
      const root = mkdtempSync(join(tmpdir(), 'supply-runs-'));
      try {
        const out: string[] = [];
        vi.spyOn(console, 'log').mockImplementation((s: string) => { out.push(s); });
        expect(await cmdFleetSupplyWork(['--contributor', '--n', '4'], {
          ...contributorDeps(root),
          readMergedRefs: async (issue: number) => issue === 8585
            ? { refs: [], truncated: false, unmerged: [8587] }
            : { refs: [], truncated: false },
        })).toBe(0);
        const text = out.join('\n');
        // The footer names the evidence once, like the possibly-landed
        // notice — the count and the issue/PR pairs, capped at three.
        expect(text).toContain('Prior attempts closed unmerged — 1 issue candidate a pull request referenced but closed without merging: issue #8585 (PR 8587).');
        expect(text).toContain('check master and the closed PRs before starting');
      } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it('leaves clean items unmarked when no closed-unmerged attempt exists', async () => {
      const root = mkdtempSync(join(tmpdir(), 'supply-runs-'));
      try {
        const { code, report } = await runContributor(['--contributor', '--json'], {
          ...contributorDeps(root),
          readMergedRefs: async () => ({ refs: [], truncated: false }),
        });
        expect(code).toBe(0);
        // Absent stays absent: no attempt found means no item carries
        // unmergedRefs and the report array stays empty — never a guessed
        // "no attempts" verdict printed as data.
        for (const item of report.items) {
          expect(item).not.toHaveProperty('unmergedRefs');
        }
        expect(report.unmergedRefs).toEqual([]);
      } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it('leaves clean items unmarked and keeps report arrays as the off-page coverage', async () => {
      const root = mkdtempSync(join(tmpdir(), 'supply-runs-'));
      try {
        const { code, report } = await runContributor(['--contributor', '--json'], {
          ...contributorDeps(root),
          readPrRefs: async () => ({ scanned: 0, refs: new Map<number, readonly number[]>() }),
          readMergedRefs: async () => ({ refs: [], truncated: false }),
        });
        expect(code).toBe(0);
        // Every check completed clean: no item carries a vetting mark it
        // cannot prove, and the report-level arrays stay the canonical
        // evidence — empty here because nothing was found.
        for (const item of report.items) {
          expect(item).not.toHaveProperty('inFlightPrs');
          expect(item).not.toHaveProperty('claimActivity');
          expect(item).not.toHaveProperty('landedRefs');
          expect(item).not.toHaveProperty('mergedRefsUnknown');
        }
        expect(report.inFlight).toEqual([]);
        expect(report.mergedRefs).toEqual([]);
        expect(report.mergedRefsUnknown).toEqual([]);
      } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it('reads no timelines when no issue candidates exist', async () => {
      const root = mkdtempSync(join(tmpdir(), 'supply-runs-'));
      try {
        const readMergedRefs = vi.fn(async () => ({ refs: [] as const, truncated: false }));
        const { code, report } = await runContributor(['--contributor', '--json'], {
          runsDir: root,
          readIssues: async () => [],
          readRoadmap: async () => [{ title: 'Roadmap only', source: 'ROADMAP.md:1' }],
          readTodos: async () => [{ title: 'Todo only', source: 'src/a.ts:1' }],
          readPrRefs: async () => ({ scanned: 0, refs: new Map<number, readonly number[]>() }),
          readMergedRefs,
        });
        expect(code).toBe(0);
        expect(readMergedRefs).not.toHaveBeenCalled();
        expect(report.sources.timelines).toEqual({ status: 'ok', count: 0 });
        expect(report.mergedRefs).toEqual([]);
        expect(report.mergedRefsUnknown).toEqual([]);
      } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it('keeps checkout-local sources unknown outside a phantom checkout while issues still list', async () => {
      const root = mkdtempSync(join(tmpdir(), 'supply-runs-'));
      try {
        const { code, report } = await runContributor(['--contributor', '--json'], {
          runsDir: root,
          readIssues: contributorDeps(root).readIssues,
          checkoutRoot: async () => null,
          checkoutElsewhere: async () => null,
          readPrRefs: async () => ({ scanned: 0, refs: new Map<number, readonly number[]>() }),
          readMergedRefs: async () => ({ refs: [], truncated: false }),
        });
        expect(code).toBe(0);
        // Outside a phantom checkout the checkout-local scans never ran, so
        // their fix names the location remedy — not a file-permission one.
        expect(report.sources.roadmap).toMatchObject({ status: 'unknown', count: null });
        expect(report.sources.todos).toMatchObject({ status: 'unknown', count: null });
        expect(report.sources.roadmap.fix).toContain('run the command from the clone');
        expect(report.sources.todos.fix).toContain('run the command from the clone');
        // The GitHub scans are unaffected by cwd and carry no fix when ok.
        expect(report.sources.issues).not.toHaveProperty('fix');
        expect(report.items.every(i => i.kind === 'issue')).toBe(true);
      } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it('names the conventional-location clone the elsewhere probe finds in the unknown-source fix', async () => {
      const root = mkdtempSync(join(tmpdir(), 'supply-runs-'));
      const found = mkdtempSync(join(tmpdir(), 'supply-elsewhere-'));
      try {
        const { code, report } = await runContributor(['--contributor', '--json'], {
          runsDir: root,
          readIssues: contributorDeps(root).readIssues,
          checkoutRoot: async () => null,
          checkoutElsewhere: async () => found,
          readPrRefs: async () => ({ scanned: 0, refs: new Map<number, readonly number[]>() }),
          readMergedRefs: async () => ({ refs: [], truncated: false }),
        });
        expect(code).toBe(0);
        // The find is a fix-text hint, never a substitute read: the
        // checkout-local sources stay unknown — only a checkout containing
        // the working directory may feed them — but each fix now names the
        // clone that exists instead of sending the reader hunting for one.
        expect(report.checkoutElsewhere).toBe(found);
        expect(report.sources.roadmap).toMatchObject({ status: 'unknown', count: null });
        expect(report.sources.todos).toMatchObject({ status: 'unknown', count: null });
        expect(report.sources.roadmap.fix).toContain(found);
        expect(report.sources.roadmap.fix).toContain('run the command from inside it');
        expect(report.sources.todos.fix).toContain(found);
      } finally {
        rmSync(root, { recursive: true, force: true });
        rmSync(found, { recursive: true, force: true });
      }
    });

    it('degrades a failed elsewhere probe to the generic fix and reports no path', async () => {
      const root = mkdtempSync(join(tmpdir(), 'supply-runs-'));
      try {
        const { code, report } = await runContributor(['--contributor', '--json'], {
          runsDir: root,
          readIssues: contributorDeps(root).readIssues,
          checkoutRoot: async () => null,
          checkoutElsewhere: async () => { throw new Error('probe failed'); },
          readPrRefs: async () => ({ scanned: 0, refs: new Map<number, readonly number[]>() }),
          readMergedRefs: async () => ({ refs: [], truncated: false }),
        });
        expect(code).toBe(0);
        // A probe that cannot complete keeps the pre-probe wording exactly —
        // unknown stays unknown and no path is claimed.
        expect(report.checkoutElsewhere).toBeUndefined();
        expect(report.sources.roadmap.fix).toContain('run the command from the clone');
        expect(report.sources.roadmap.fix).not.toContain('a clone exists at');
      } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it('never runs the elsewhere probe when the working directory sits inside a checkout', async () => {
      const root = mkdtempSync(join(tmpdir(), 'supply-runs-'));
      const checkout = mkdtempSync(join(tmpdir(), 'supply-co-'));
      try {
        const elsewhere = vi.fn(async () => '/nowhere');
        const { code, report } = await runContributor(['--contributor', '--json'], {
          ...contributorDeps(root),
          checkoutRoot: async () => checkout,
          checkoutElsewhere: elsewhere,
        });
        expect(code).toBe(0);
        // checkoutElsewhere rides the report only on the absent ancestor
        // verdict; inside a checkout the local sources read and no hint
        // exists to report.
        expect(elsewhere).not.toHaveBeenCalled();
        expect(report.checkoutElsewhere).toBeUndefined();
        expect(report.sources.roadmap.status).toBe('ok');
      } finally {
        rmSync(root, { recursive: true, force: true });
        rmSync(checkout, { recursive: true, force: true });
      }
    });

    it('withholds checkout-local blob URLs when the checkout remotes name only other repositories', async () => {
      const root = mkdtempSync(join(tmpdir(), 'supply-runs-'));
      const checkout = mkdtempSync(join(tmpdir(), 'supply-co-'));
      try {
        // A fork-only clone passes phantomCheckoutRoot's package.json test,
        // but its ROADMAP/TODO content may diverge from upstream — pairing a
        // local file:line ref with an ashlrai/phantom@master blob URL would
        // point at content the read may not match, so the link is withheld
        // and the report names the remotes that proved the divergence.
        const { code, report } = await runContributor(['--contributor', '--json'], {
          ...contributorDeps(root),
          checkoutRoot: async () => checkout,
          checkoutRemoteRepos: () => ['contributor/phantom'],
        });
        expect(code).toBe(0);
        expect(report.checkoutRemotes).toEqual(['contributor/phantom']);
        // The same divergence that withholds the blob URLs also means this
        // checkout cannot be the contribution clone — verify-changed diffs
        // against origin/master — so the report names the remediation the
        // way an unknown source's fix does.
        expect(report.checkoutRemoteFix).toContain('no remote tracks ashlrai/phantom');
        expect(report.checkoutRemoteFix).toContain('origin/master');
        expect(report.checkoutRemoteFix).toContain('docs/CONTRIBUTE-WITH-AN-AGENT.md');
        const local = report.items.filter(i => i.kind !== 'issue');
        expect(local.length).toBe(2);
        for (const item of local) expect(item).not.toHaveProperty('url');
        // Issue items keep their tracker link either way — it names the
        // issue page the scan read, not the checkout.
        for (const item of report.items.filter(i => i.kind === 'issue')) {
          expect(item.url).toMatch(/^https:\/\/github\.com\/ashlrai\/phantom\/issues\/\d+$/);
        }
      } finally {
        rmSync(root, { recursive: true, force: true });
        rmSync(checkout, { recursive: true, force: true });
      }
    });

    it('keeps checkout-local blob URLs when any remote tracks the canonical repo', async () => {
      const root = mkdtempSync(join(tmpdir(), 'supply-runs-'));
      const checkout = mkdtempSync(join(tmpdir(), 'supply-co-'));
      try {
        // The documented contributor layout pairs a fork origin with an
        // upstream tracking ashlrai/phantom — one canonical remote is
        // evidence the local content can be upstream's, so the links stay
        // and the report names every remote it resolved.
        const { code, report } = await runContributor(['--contributor', '--json'], {
          ...contributorDeps(root),
          checkoutRoot: async () => checkout,
          checkoutRemoteRepos: () => ['contributor/phantom', 'ashlrai/phantom'],
        });
        expect(code).toBe(0);
        expect(report.checkoutRemotes).toEqual(['contributor/phantom', 'ashlrai/phantom']);
        // Upstream tracking is proven, so no divergence fix is claimed.
        expect(report.checkoutRemoteFix).toBeUndefined();
        expect(report.items.find(i => i.ref === 'ROADMAP.md:4')).toMatchObject({
          url: 'https://github.com/ashlrai/phantom/blob/master/ROADMAP.md#L4',
        });
      } finally {
        rmSync(root, { recursive: true, force: true });
        rmSync(checkout, { recursive: true, force: true });
      }
    });

    it('keeps checkout-local blob URLs when no GitHub remote resolves', async () => {
      const root = mkdtempSync(join(tmpdir(), 'supply-runs-'));
      const checkout = mkdtempSync(join(tmpdir(), 'supply-co-'));
      try {
        // An empty remote read — no .git, an unreadable config, or only
        // non-GitHub remotes — is no canonical evidence either way, not
        // proof of divergence, so the links stay exactly as before and the
        // report carries the empty list as the evidence.
        const { code, report } = await runContributor(['--contributor', '--json'], {
          ...contributorDeps(root),
          checkoutRoot: async () => checkout,
          checkoutRemoteRepos: () => [],
        });
        expect(code).toBe(0);
        expect(report.checkoutRemotes).toEqual([]);
        // An empty remote read is no divergence evidence, so no fix is claimed.
        expect(report.checkoutRemoteFix).toBeUndefined();
        expect(report.items.find(i => i.ref === 'ROADMAP.md:4')).toMatchObject({
          url: 'https://github.com/ashlrai/phantom/blob/master/ROADMAP.md#L4',
        });
      } finally {
        rmSync(root, { recursive: true, force: true });
        rmSync(checkout, { recursive: true, force: true });
      }
    });

    it('omits checkoutRemotes and never probes remotes when no checkout-local source ran', async () => {
      const root = mkdtempSync(join(tmpdir(), 'supply-runs-'));
      try {
        const probe = vi.fn(() => ['ashlrai/phantom']);
        const { code, report } = await runContributor(['--contributor', '--json'], {
          runsDir: root,
          readIssues: contributorDeps(root).readIssues,
          checkoutRoot: async () => null,
          checkoutElsewhere: async () => null,
          readPrRefs: async () => ({ scanned: 0, refs: new Map<number, readonly number[]>() }),
          readMergedRefs: async () => ({ refs: [], truncated: false }),
          checkoutRemoteRepos: probe,
        });
        expect(code).toBe(0);
        // checkout === null means roadmap/todos never ran, so there is no
        // checkout to name remotes for — the field stays absent and the
        // probe is never paid.
        expect(probe).not.toHaveBeenCalled();
        expect(report.checkoutRemotes).toBeUndefined();
        expect(report.checkoutRemoteFix).toBeUndefined();
        expect(report.items.every(i => i.kind === 'issue')).toBe(true);
      } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it('prints the withheld-URL note naming the remotes in text mode', async () => {
      const root = mkdtempSync(join(tmpdir(), 'supply-runs-'));
      const checkout = mkdtempSync(join(tmpdir(), 'supply-co-'));
      try {
        const out: string[] = [];
        vi.spyOn(console, 'log').mockImplementation((s: string) => { out.push(s); });
        expect(await cmdFleetSupplyWork(['--contributor', '--n', '4'], {
          ...contributorDeps(root),
          checkoutRoot: async () => checkout,
          checkoutRemoteRepos: () => ['contributor/phantom'],
        })).toBe(0);
        const text = out.join('\n');
        // The note names why the checkout-local items printed no blob URL —
        // a bare missing link never reads as a scan gap — and the remotes
        // the JSON report's checkoutRemotes field carries.
        expect(text).toContain('carry no blob URL');
        expect(text).toContain('contributor/phantom');
        expect(text).toContain('not ashlrai/phantom');
        // The same divergence also means the checkout cannot serve the
        // contribution flow's diff base, so the fix prints under the
        // `  name: fix` shape the unknown-source block uses — the JSON
        // report's checkoutRemoteFix string verbatim.
        expect(text).toContain('checkout remotes: no remote tracks ashlrai/phantom');
        expect(text).toContain('origin/master');
        expect(text).toContain('docs/CONTRIBUTE-WITH-AN-AGENT.md');
        // Issue items still print their tracker URL; the local refs print
        // with no blob line under them.
        expect(text).toContain('https://github.com/ashlrai/phantom/issues/8585');
        expect(text).not.toContain('blob/master/ROADMAP.md');
      } finally {
        rmSync(root, { recursive: true, force: true });
        rmSync(checkout, { recursive: true, force: true });
      }
    });

    it('names the file remedy, not the location one, when a checkout-local read fails inside the checkout', async () => {
      const root = mkdtempSync(join(tmpdir(), 'supply-runs-'));
      try {
        const { code, report } = await runContributor(['--contributor', '--json'], {
          ...contributorDeps(root),
          checkoutRoot: async () => root,
          readRoadmap: async () => { throw new Error('EACCES'); },
        });
        expect(code).toBe(0);
        // Inside a phantom checkout a failed ROADMAP.md read is a file
        // problem: the fix says check readability, not "run inside the
        // clone" — this run already is inside one.
        expect(report.sources.roadmap).toMatchObject({ status: 'unknown', count: null });
        expect(report.sources.roadmap.fix).toContain('check it is readable');
        expect(report.sources.roadmap.fix).not.toContain('run the command from the clone');
        // The sibling checkout source still reads cleanly and carries no fix.
        expect(report.sources.todos).toEqual({ status: 'ok', count: 1 });
      } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it('prints each unknown source\'s fix under the source list in text mode', async () => {
      const root = mkdtempSync(join(tmpdir(), 'supply-runs-'));
      try {
        const out: string[] = [];
        vi.spyOn(console, 'log').mockImplementation((s: string) => { out.push(s); });
        expect(await cmdFleetSupplyWork(['--contributor', '--n', '4'], {
          ...contributorDeps(root),
          readPrRefs: async () => { throw new Error('github unavailable'); },
          checkoutRoot: async () => null,
          checkoutElsewhere: async () => null,
        })).toBe(0);
        const text = out.join('\n');
        // The remediation block follows the bare source statuses: a human
        // reading text mode sees what would let each scan read, matching
        // the JSON entries' fix fields. Outside a checkout, roadmap and
        // todos never ran; prs hit the GitHub transport failure.
        expect(text).toContain('A source that reports unknown could not be read — it is not empty:');
        expect(text).toContain('prs: the GitHub scan could not be read');
        expect(text).toContain('roadmap: reads the roadmap files (ROADMAP.md or docs/ROADMAP*.md) inside the phantom checkout — run the command from the clone');
        expect(text).toContain('todos: reads the src/ TODO comments inside the phantom checkout');
        // Sources that read fine carry no fix line.
        const fixSection = text.slice(text.indexOf('could not be read — it is not empty:'));
        expect(fixSection).not.toContain('issues: the GitHub');
        expect(fixSection).not.toContain('timelines: the GitHub');
      } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it('marks GitHub scans flagged incomplete as partial sources in JSON and text', async () => {
      const root = mkdtempSync(join(tmpdir(), 'supply-runs-'));
      try {
        const deps = {
          ...contributorDeps(root),
          readIssues: async (scan?: { incomplete?: { value: boolean } }) => {
            if (scan?.incomplete !== undefined) scan.incomplete.value = true;
            return [issueCandidate(8585), issueCandidate(8582)];
          },
          readPrRefs: async (scan?: { incomplete?: { value: boolean } }) => {
            if (scan?.incomplete !== undefined) scan.incomplete.value = true;
            return { scanned: 3, refs: new Map<number, readonly number[]>() };
          },
        };
        const { code, report } = await runContributor(['--contributor', '--json'], deps);
        expect(code).toBe(0);
        // The scans read real rows, so the sources stay ok — but GitHub
        // flagged the result sets incomplete, so partial rides beside the
        // counts: items, available and in-flight marks are lower bounds.
        expect(report.sources.issues).toEqual({ status: 'ok', count: 2, partial: true });
        expect(report.sources.prs).toEqual({ status: 'ok', count: 3, partial: true });
        // Text mode marks the source lines and prints the caveat naming
        // which verdict to doubt.
        const out: string[] = [];
        vi.spyOn(console, 'log').mockImplementation((s: string) => { out.push(s); });
        expect(await cmdFleetSupplyWork(['--contributor'], deps)).toBe(0);
        const text = out.join('\n');
        expect(text).toContain('issues: 2 (partial)');
        expect(text).toContain('prs: 3 (partial)');
        expect(text).toContain('The issue scan reported incomplete results');
        expect(text).toContain('The open pull-request scan reported incomplete results');
      } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it('names installing gh in the fix when the machine provably has none', async () => {
      const root = mkdtempSync(join(tmpdir(), 'supply-runs-'));
      try {
        const ghPresence = vi.fn(() => 'absent' as const);
        const { code, report } = await runContributor(['--contributor', '--json'], {
          ...contributorDeps(root),
          readIssues: async () => { throw new Error('github unavailable'); },
          readPrRefs: async () => { throw new Error('github unavailable'); },
          ghPresence,
        });
        expect(code).toBe(0);
        // Every unknown GitHub source names the install before the login —
        // "sign in to gh" is impossible advice on a machine with no gh — and
        // the retry survives because the anonymous read needs no gh.
        for (const name of ['issues', 'prs']) {
          expect(report.sources[name]!.fix).toContain('gh is not installed on this machine');
          expect(report.sources[name]!.fix).toContain('install gh from https://cli.github.com and run `gh auth login`');
          expect(report.sources[name]!.fix).not.toContain('sign in to gh');
        }
        // The probe ran once for the whole report, not once per source, and
        // timelines never ran: no issue items were emitted.
        expect(ghPresence).toHaveBeenCalledTimes(1);
        expect(report.sources.timelines).toEqual({ status: 'ok', count: 0 });
      } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it('applies the gh-absent fix to every unknown GitHub source, timelines included', async () => {
      const root = mkdtempSync(join(tmpdir(), 'supply-runs-'));
      try {
        const { code, report } = await runContributor(['--contributor', '--json'], {
          ...contributorDeps(root),
          readPrRefs: async () => { throw new Error('github unavailable'); },
          readMergedRefs: async () => null,
          ghPresence: () => 'absent',
        });
        expect(code).toBe(0);
        expect(report.sources.prs.fix).toContain('gh is not installed on this machine');
        expect(report.sources.timelines.fix).toContain('gh is not installed on this machine');
        // The issues scan read fine, so it carries no fix at all.
        expect(report.sources.issues).toEqual({ status: 'ok', count: 2 });
      } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it('prints the gh-absent fix in text mode too', async () => {
      const root = mkdtempSync(join(tmpdir(), 'supply-runs-'));
      try {
        const out: string[] = [];
        vi.spyOn(console, 'log').mockImplementation((s: string) => { out.push(s); });
        expect(await cmdFleetSupplyWork(['--contributor', '--n', '4'], {
          ...contributorDeps(root),
          readIssues: async () => { throw new Error('github unavailable'); },
          readPrRefs: async () => { throw new Error('github unavailable'); },
          ghPresence: () => 'absent',
        })).toBe(0);
        const text = out.join('\n');
        for (const name of ['issues', 'prs']) {
          expect(text).toContain(`${name}: the GitHub scan could not be read`);
        }
        expect(text).toContain('gh is not installed on this machine');
        expect(text).toContain('install gh from https://cli.github.com and run `gh auth login`');
      } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it('keeps the generic sign-in fix when gh is installed or the check cannot complete', async () => {
      const root = mkdtempSync(join(tmpdir(), 'supply-runs-'));
      try {
        for (const presence of ['ok', 'unknown'] as const) {
          const { code, report } = await runContributor(['--contributor', '--json'], {
            ...contributorDeps(root),
            readPrRefs: async () => { throw new Error('github unavailable'); },
            ghPresence: () => presence,
          });
          expect(code).toBe(0);
          // Installed gh makes "sign in to gh" real advice; an unverifiable
          // probe claims no absence — both keep the generic fix.
          expect(report.sources.prs.fix).toContain('sign in to gh');
          expect(report.sources.prs.fix).not.toContain('not installed');
        }
        // A throwing seam degrades the same way: unknown stays unknown.
        const { report } = await runContributor(['--contributor', '--json'], {
          ...contributorDeps(root),
          readPrRefs: async () => { throw new Error('github unavailable'); },
          ghPresence: () => { throw new Error('probe failed'); },
        });
        expect(report.sources.prs.fix).toContain('sign in to gh');
        expect(report.sources.prs.fix).not.toContain('not installed');
      } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it('never probes gh when every source reads', async () => {
      const root = mkdtempSync(join(tmpdir(), 'supply-runs-'));
      try {
        const ghPresence = vi.fn(() => 'absent' as const);
        const { code } = await runContributor(['--contributor', '--json'], { ...contributorDeps(root), ghPresence });
        expect(code).toBe(0);
        expect(ghPresence).not.toHaveBeenCalled();
      } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it('names the feedback path when a complete scan verifies empty supply', async () => {
      const root = mkdtempSync(join(tmpdir(), 'supply-runs-'));
      try {
        // The first-time contributor's dead end: every source read cleanly
        // and nothing is pickable. "found 0 of 0" alone reads as broken or
        // abandoned, so the report names the documented way to put work on
        // the list — file a request, earn the agent-ready label.
        const out: string[] = [];
        vi.spyOn(console, 'log').mockImplementation((s: string) => { out.push(s); });
        const code = await cmdFleetSupplyWork(['--contributor'], {
          runsDir: root,
          readIssues: async () => [],
          readRoadmap: async () => [],
          readTodos: async () => [],
          readPrRefs: async () => ({ scanned: 0, refs: new Map<number, readonly number[]>() }),
          readMergedRefs: async () => ({ refs: [], truncated: false }),
          // Outside a checkout the local sources stay unknown — the note
          // still prints: it claims only what the verified issues scan proved.
          checkoutRoot: async () => null,
          checkoutElsewhere: async () => null,
        });
        expect(code).toBe(0);
        const text = out.join('\n');
        expect(text).toContain('found 0 of 0 available');
        expect(text).toContain('No pickable items');
        expect(text).toContain('agent-ready');
        expect(text).toContain('docs/COMMUNITY.md#how-feedback-gets-triaged');
      } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it('stays silent on the empty-supply note when the issue scan cannot prove the tracker is empty', async () => {
      const root = mkdtempSync(join(tmpdir(), 'supply-runs-'));
      try {
        const out: string[] = [];
        vi.spyOn(console, 'log').mockImplementation((s: string) => { out.push(s); });
        const code = await cmdFleetSupplyWork(['--contributor'], {
          runsDir: root,
          readIssues: async () => { throw new Error('github unavailable'); },
          readRoadmap: async () => [],
          readTodos: async () => [],
          readPrRefs: async () => ({ scanned: 0, refs: new Map<number, readonly number[]>() }),
          readMergedRefs: async () => ({ refs: [], truncated: false }),
          checkoutRoot: async () => null,
          checkoutElsewhere: async () => null,
          ghPresence: () => 'ok',
        });
        expect(code).toBe(0);
        const text = out.join('\n');
        // An unreadable scan is unknown, not empty — the fix block carries
        // the next step, and claiming "no open issue carries the labels"
        // would fabricate a verdict the scan never reached.
        expect(text).not.toContain('No pickable items');
        expect(text).toContain('could not be read — it is not empty');
      } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it('stays silent on the empty-supply note when the issue scan is partial', async () => {
      const root = mkdtempSync(join(tmpdir(), 'supply-runs-'));
      try {
        const out: string[] = [];
        vi.spyOn(console, 'log').mockImplementation((s: string) => { out.push(s); });
        const code = await cmdFleetSupplyWork(['--contributor'], {
          runsDir: root,
          // GitHub flagged the page incomplete: zero rows came back, but the
          // matching set is a lower bound — the tracker cannot be called empty.
          readIssues: async (scan?: { incomplete?: { value: boolean } }) => {
            if (scan?.incomplete !== undefined) scan.incomplete.value = true;
            return [];
          },
          readRoadmap: async () => [],
          readTodos: async () => [],
          readPrRefs: async () => ({ scanned: 0, refs: new Map<number, readonly number[]>() }),
          readMergedRefs: async () => ({ refs: [], truncated: false }),
          checkoutRoot: async () => null,
          checkoutElsewhere: async () => null,
        });
        expect(code).toBe(0);
        const text = out.join('\n');
        expect(text).not.toContain('No pickable items');
        expect(text).toContain('reported incomplete results');
      } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it('stays silent on the empty-supply note when checkout-local items fill the list', async () => {
      const root = mkdtempSync(join(tmpdir(), 'supply-runs-'));
      try {
        const out: string[] = [];
        vi.spyOn(console, 'log').mockImplementation((s: string) => { out.push(s); });
        const code = await cmdFleetSupplyWork(['--contributor'], {
          runsDir: root,
          readIssues: async () => [],
          readRoadmap: async () => [{ title: 'Roadmap only', source: 'ROADMAP.md:1' }],
          readTodos: async () => [],
          readPrRefs: async () => ({ scanned: 0, refs: new Map<number, readonly number[]>() }),
          readMergedRefs: async () => ({ refs: [], truncated: false }),
          // A non-null checkout is what lets the stubbed local readers run —
          // outside() would reject them before the stubs could answer.
          checkoutRoot: async () => root,
        });
        expect(code).toBe(0);
        const text = out.join('\n');
        // The page is not empty — a maintainer-side item listed — so the
        // "no pickable items" claim would be false.
        expect(text).toContain('ROADMAP.md:1 — Roadmap only');
        expect(text).not.toContain('No pickable items');
      } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it('names the no-verified-clean verdict when every ranked item carries doubt', async () => {
      const root = mkdtempSync(join(tmpdir(), 'supply-runs-'));
      try {
        // The all-doubtful page: every issue the scan found is possibly-
        // landed or tracker-flagged and no checkout-local item exists, so
        // the whole ranked supply sits in a doubt tier. The per-item marks
        // and the landed/flagged notices name each item's doubt, but only
        // this verdict says the page holds no verified-clean candidate at
        // all — an all-doubtful list must not read as equal options.
        const out: string[] = [];
        vi.spyOn(console, 'log').mockImplementation((s: string) => { out.push(s); });
        const issue = (n: number, title: string, labels?: string[]) => ({
          title, source: `GitHub issue #${n}`, dataClass: 'public' as const,
          ...(labels === undefined ? {} : { labels }),
          guidance: `Reference "Fixes #${n}" in the PR body so the issue closes on merge. See docs/CONTRIBUTE-WITH-AN-AGENT.md for the contribution flow.`,
        });
        const deps = {
          ...contributorDeps(root),
          readIssues: async () => [
            issue(8001, 'Landed work', ['help wanted']),
            issue(8002, 'Flagged work', ['help wanted', 'wontfix']),
          ],
          readRoadmap: async () => [],
          readTodos: async () => [],
          readMergedRefs: async (n: number) =>
            n === 8001 ? { refs: [9701], truncated: false } : { refs: [], truncated: false },
        };
        expect(await cmdFleetSupplyWork(['--contributor'], deps)).toBe(0);
        let text = out.join('\n');
        expect(text).toContain('No verified-clean supply');
        expect(text).toContain('possibly-landed');
        expect(text).toContain('agent-ready');
        expect(text).toContain('docs/COMMUNITY.md#how-feedback-gets-triaged');
        // The verdict is a supply-wide claim, not a per-page one: a clean
        // issue anywhere in the ranked supply keeps it silent even when
        // the doubtful items still fill the page.
        out.length = 0;
        expect(await cmdFleetSupplyWork(['--contributor'], {
          ...deps,
          readIssues: async () => [
            issue(8003, 'Clean work', ['help wanted']),
            issue(8001, 'Landed work', ['help wanted']),
            issue(8002, 'Flagged work', ['help wanted', 'wontfix']),
          ],
        })).toBe(0);
        text = out.join('\n');
        expect(text).not.toContain('No verified-clean supply');
      } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it('stays silent on the no-verified-clean verdict when doubt is only check-first evidence', async () => {
      const root = mkdtempSync(join(tmpdir(), 'supply-runs-'));
      try {
        // Clean-tier items carrying only non-demoting marks — a closed-
        // unmerged prior attempt and an open in-flight claim — are still
        // verified-clean supply: the marks say "check before starting",
        // not "this may be landed or unpickable". Counting them as doubt
        // would cry exhausted-clean-supply over a healthy page.
        const out: string[] = [];
        vi.spyOn(console, 'log').mockImplementation((s: string) => { out.push(s); });
        const code = await cmdFleetSupplyWork(['--contributor'], {
          ...contributorDeps(root),
          readIssues: async () => [{
            title: 'Attempted work', source: 'GitHub issue #8101', dataClass: 'public' as const,
            labels: ['help wanted'],
            guidance: 'Reference "Fixes #8101" in the PR body so the issue closes on merge. See docs/CONTRIBUTE-WITH-AN-AGENT.md for the contribution flow.',
          }],
          readRoadmap: async () => [],
          readTodos: async () => [],
          readPrRefs: async () => ({ scanned: 1, refs: new Map([[8101, [8200]]]) }),
          readMergedRefs: async () => ({ refs: [], unmerged: [8150], truncated: false }),
        });
        expect(code).toBe(0);
        const text = out.join('\n');
        // The item lists with both check-first marks and stays clean-tier.
        expect(text).toContain('GitHub issue #8101');
        expect(text).toContain('in flight:');
        expect(text).toContain('unmerged PR');
        expect(text).not.toContain('No verified-clean supply');
      } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it('names the no-verified-clean verdict when every landed-work check is unfinished', async () => {
      const root = mkdtempSync(join(tmpdir(), 'supply-runs-'));
      try {
        // Every issue's timeline read failed, so no landed-work verdict
        // completed: the items sit in the clean tier by default but none
        // is verified-clean — an absent mark is an unrun check, not a
        // clean bill. The verdict names that doubt rather than letting
        // the page read as untouched supply.
        const out: string[] = [];
        vi.spyOn(console, 'log').mockImplementation((s: string) => { out.push(s); });
        const code = await cmdFleetSupplyWork(['--contributor'], {
          ...contributorDeps(root),
          readIssues: async () => [{
            title: 'Unchecked work', source: 'GitHub issue #8201', dataClass: 'public' as const,
            labels: ['help wanted'],
            guidance: 'Reference "Fixes #8201" in the PR body so the issue closes on merge. See docs/CONTRIBUTE-WITH-AN-AGENT.md for the contribution flow.',
          }],
          readRoadmap: async () => [],
          readTodos: async () => [],
          // A null read is the unreadable-timeline verdict: the issue lands
          // under mergedRefsUnknown and its landed check never completed.
          readMergedRefs: async () => null,
        });
        expect(code).toBe(0);
        const text = out.join('\n');
        expect(text).toContain('merged-refs unknown');
        expect(text).toContain('No verified-clean supply');
        expect(text).toContain('unfinished merged-reference check');
      } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it('reports the tracker open-issue total beside the supply count', async () => {
      const root = mkdtempSync(join(tmpdir(), 'supply-runs-'));
      try {
        const { code, report } = await runContributor(['--contributor', '--json'], {
          ...contributorDeps(root),
          // A scan that attaches the tracker's reported total: count is the
          // supply-marked subset, total is every open issue the query
          // matched — "1 of 847" is thin labeling on a large tracker, not a
          // small one.
          readIssues: async (scan?: { total?: { value: number | null } }) => {
            if (scan?.total !== undefined) scan.total.value = 847;
            return [issueCandidate(8585)];
          },
        });
        expect(code).toBe(0);
        expect(report.sources.issues).toEqual({ status: 'ok', count: 1, total: 847 });
        // A scan attaching no total leaves the field absent — the report
        // never guesses a tracker size it was not told.
        const bare = await runContributor(['--contributor', '--json'], contributorDeps(root));
        expect(bare.report.sources.issues).toEqual({ status: 'ok', count: 2 });
        expect(bare.report.sources.issues).not.toHaveProperty('total');
      } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it('prints the open-issue total on the issues source line in text mode', async () => {
      const root = mkdtempSync(join(tmpdir(), 'supply-runs-'));
      try {
        const out: string[] = [];
        vi.spyOn(console, 'log').mockImplementation((s: string) => { out.push(s); });
        expect(await cmdFleetSupplyWork(['--contributor'], {
          ...contributorDeps(root),
          readIssues: async (scan?: { total?: { value: number | null } }) => {
            if (scan?.total !== undefined) scan.total.value = 847;
            return [issueCandidate(8585)];
          },
        })).toBe(0);
        const text = out.join('\n');
        expect(text).toContain('issues: 1 of 847 open');
        // Sources with no tracker total keep their bare count lines.
        expect(text).toContain('prs: 0');
        expect(text).toContain('timelines: 1');
      } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it('reports the tracker open-PR total beside the scanned count', async () => {
      const root = mkdtempSync(join(tmpdir(), 'supply-runs-'));
      try {
        const { code, report } = await runContributor(['--contributor', '--json'], {
          ...contributorDeps(root),
          // The PR scan's own reported total: scanned counts the PR rows the
          // in-flight check read, total is every open PR the query matched —
          // on a partial scan "57 of 340" says how much of the claim check
          // the marks could miss, where a bare count reads as full coverage.
          readPrRefs: async (scan?: { total?: { value: number | null } }) => {
            if (scan?.total !== undefined) scan.total.value = 340;
            return { scanned: 57, refs: new Map<number, readonly number[]>() };
          },
        });
        expect(code).toBe(0);
        expect(report.sources.prs).toEqual({ status: 'ok', count: 57, total: 340 });
        // A scan attaching no total leaves the field absent — the report
        // never guesses a tracker size it was not told.
        const bare = await runContributor(['--contributor', '--json'], contributorDeps(root));
        expect(bare.report.sources.prs).toEqual({ status: 'ok', count: 0 });
        expect(bare.report.sources.prs).not.toHaveProperty('total');
      } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it('prints the open-PR total on the prs source line in text mode', async () => {
      const root = mkdtempSync(join(tmpdir(), 'supply-runs-'));
      try {
        const out: string[] = [];
        vi.spyOn(console, 'log').mockImplementation((s: string) => { out.push(s); });
        expect(await cmdFleetSupplyWork(['--contributor'], {
          ...contributorDeps(root),
          readPrRefs: async (scan?: { total?: { value: number | null } }) => {
            if (scan?.total !== undefined) scan.total.value = 340;
            return { scanned: 57, refs: new Map<number, readonly number[]>() };
          },
        })).toBe(0);
        const text = out.join('\n');
        expect(text).toContain('prs: 57 of 340 open');
      } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it('names an empty tracker when the reported open-issue total is zero', async () => {
      const root = mkdtempSync(join(tmpdir(), 'supply-runs-'));
      try {
        const out: string[] = [];
        vi.spyOn(console, 'log').mockImplementation((s: string) => { out.push(s); });
        const code = await cmdFleetSupplyWork(['--contributor'], {
          runsDir: root,
          readIssues: async (scan?: { total?: { value: number | null } }) => {
            if (scan?.total !== undefined) scan.total.value = 0;
            return [];
          },
          readRoadmap: async () => [],
          readTodos: async () => [],
          readPrRefs: async () => ({ scanned: 0, refs: new Map<number, readonly number[]>() }),
          readMergedRefs: async () => ({ refs: [], truncated: false }),
          checkoutRoot: async () => null,
          checkoutElsewhere: async () => null,
        });
        expect(code).toBe(0);
        const text = out.join('\n');
        expect(text).toContain('issues: 0 of 0 open');
        // Zero open issues means file the first — the label ask still rides
        // the shared tail since a new report earns it the same way.
        expect(text).toContain('the tracker reports no open issues');
        expect(text).toContain('file a bug or feature request and ask for the agent-ready label');
      } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it('points at labeling existing work when open issues exist but none is supply-marked', async () => {
      const root = mkdtempSync(join(tmpdir(), 'supply-runs-'));
      try {
        const out: string[] = [];
        vi.spyOn(console, 'log').mockImplementation((s: string) => { out.push(s); });
        const code = await cmdFleetSupplyWork(['--contributor'], {
          runsDir: root,
          // The tracker reports 640 open issues and the complete scan kept
          // zero supply candidates: the gap is labeling, not filing — the
          // faster route names asking for the label on a well-scoped one.
          readIssues: async (scan?: { total?: { value: number | null } }) => {
            if (scan?.total !== undefined) scan.total.value = 640;
            return [];
          },
          readRoadmap: async () => [],
          readTodos: async () => [],
          readPrRefs: async () => ({ scanned: 0, refs: new Map<number, readonly number[]>() }),
          readMergedRefs: async () => ({ refs: [], truncated: false }),
          checkoutRoot: async () => null,
          checkoutElsewhere: async () => null,
        });
        expect(code).toBe(0);
        const text = out.join('\n');
        expect(text).toContain('issues: 0 of 640 open');
        expect(text).toContain('the tracker reports 640 open issues and none carries the supply labels');
        expect(text).toContain('ask for the agent-ready label on a well-scoped open issue');
      } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it('refuses --lane beside --contributor, valued or dangling', async () => {
      const err = vi.spyOn(console, 'error').mockImplementation(() => {});
      for (const args of [
        ['--contributor', '--lane', 'codex'],
        ['--contributor', '--lane=codex'],
        ['--contributor', '--lane'],
      ]) {
        expect(await cmdFleetSupplyWork(args)).toBe(2);
      }
      for (const call of err.mock.calls) expect(call[0]).toContain('takes no --lane');
    });

    it('rejects out-of-range --n and valued --contributor spellings', async () => {
      const err = vi.spyOn(console, 'error').mockImplementation(() => {});
      for (const args of [
        ['--contributor', '--n', '500'],
        ['--contributor', '--n=0'],
        ['--contributor=x'],
        ['--contributor', '--contributor'],
        ['--contributor', '--bogus'],
      ]) {
        expect(await cmdFleetSupplyWork(args)).toBe(2);
      }
      for (const call of err.mock.calls) expect(call[0]).toContain('phm fleet supply');
    });

    it('lists the --contributor form in the fleet command index', async () => {
      // `phm fleet --help` is the command list a first-time contributor scans;
      // the --lane form was listed but --contributor was not, so the work-
      // discovery verb stayed invisible outside its own --help.
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      try {
        expect(await cmdFleet(['--help'])).toBe(0);
        const output = log.mock.calls.flat().join('\n');
        expect(output).toContain('phm fleet supply --contributor');
        expect(output).toContain('phm fleet supply --lane');
      } finally { log.mockRestore(); }
    });

    it('supplyContributorItems dedupes by title, bounds by n and classifies each kind', () => {
      const items = supplyContributorItems([
        { title: 'Fix the bug', source: 'src/a.ts:1' },
        { title: 'Fix the bug.', source: 'src/b.ts:2' },
        { title: 'GitHub work', source: 'GitHub issue #42' },
        { title: 'Roadmap work', source: 'ROADMAP.md:7' },
        { title: 'Odd source', source: 'docs/NOTES.md:3' },
      ], 10);
      // The trailing-period title hashes to the same work as the first.
      expect(items).toHaveLength(4);
      // Checkout-local items link the file's blob URL on the named repo —
      // `#L<n>` anchored to the ref's line — like issue items link the
      // tracker page, so every item resolves without a clone.
      expect(items[0]).toEqual({
        kind: 'todo', ref: 'src/a.ts:1', title: 'Fix the bug',
        url: 'https://github.com/ashlrai/phantom/blob/master/src/a.ts#L1',
      });
      expect(items[1]).toEqual({
        kind: 'issue', ref: 'GitHub issue #42', title: 'GitHub work',
        url: 'https://github.com/ashlrai/phantom/issues/42',
      });
      expect(items[2]).toEqual({
        kind: 'roadmap', ref: 'ROADMAP.md:7', title: 'Roadmap work',
        url: 'https://github.com/ashlrai/phantom/blob/master/ROADMAP.md#L7',
      });
      // Any non-issue, non-roadmap ref is checkout-local work: the todo kind.
      expect(items[3]).toEqual({
        kind: 'todo', ref: 'docs/NOTES.md:3', title: 'Odd source',
        url: 'https://github.com/ashlrai/phantom/blob/master/docs/NOTES.md#L3',
      });
      // A candidate's guidance passes through cleaned, like title and ref;
      // candidates without one emit no guidance key at all.
      const guided = supplyContributorItems([{
        title: 'Guided work', source: 'GitHub issue #77',
        guidance: 'Reference "Fixes #77" in the PR body.\u0007 See the guide.',
      }], 5);
      expect(guided[0]).toEqual({
        kind: 'issue', ref: 'GitHub issue #77', title: 'Guided work',
        url: 'https://github.com/ashlrai/phantom/issues/77',
        guidance: 'Reference "Fixes #77" in the PR body. See the guide.',
      });
      // A candidate's labels pass through cleaned, deduplicated and sorted —
      // a control character or a blank entry never reaches the item, and
      // candidates without any emit no labels key at all.
      const labeled = supplyContributorItems([{
        title: 'Labeled work', source: 'GitHub issue #88',
        labels: ['help wanted', 'good first issue\u0007', 'good first issue', '  '],
      }], 5);
      expect(labeled[0]).toEqual({
        kind: 'issue', ref: 'GitHub issue #88', title: 'Labeled work',
        url: 'https://github.com/ashlrai/phantom/issues/88',
        labels: ['good first issue', 'help wanted'],
        goodFirstIssue: true,
      });
      expect(supplyContributorItems([{ title: 'Only', source: 'ROADMAP.md:1' }], 0)).toEqual([]);
      // Control characters never reach the printed ref or title.
      const dirty = supplyContributorItems([{ title: 'Bad\u0007title', source: 'src/dirty.ts:9\u0007' }], 5);
      expect(dirty[0]).toEqual({
        kind: 'todo', ref: 'src/dirty.ts:9', title: 'Bad title',
        url: 'https://github.com/ashlrai/phantom/blob/master/src/dirty.ts#L9',
      });
    });

    it('supplyContributorItems keeps distinct issues that share a title while checkout-local repeats still collapse', () => {
      // Two open issues can carry the same title — duplicate filings,
      // template submissions — and they are still two tracker rows with
      // their own labels, activity and claim marks. Title-deduping them
      // would hide real supply and undercount `available`, so issue items
      // dedupe on the issue number instead. Checkout-local items keep the
      // one-item-per-title rule: a ROADMAP line or TODO comment describing
      // the same work as an emitted item collapses into it.
      const items = supplyContributorItems([
        { title: 'Fix the flaky probe', source: 'GitHub issue #5' },
        { title: 'Fix the flaky probe', source: 'GitHub issue #9', labels: ['good first issue'] },
        // The same title under a checkout-local source is the same work the
        // issue already lists — it collapses into the issue item.
        { title: 'Fix the flaky probe', source: 'ROADMAP.md:7' },
        // A repeated tracker row is the only true issue duplicate: same
        // number, even under a different title spelling, emits once.
        { title: 'Flaky probe, revisited', source: 'GitHub issue #5' },
        { title: 'Distinct work', source: 'src/core/y.ts:3' },
      ], 10);
      // The labelled issue promotes to the starter tier; scan order holds
      // inside each group, so #5 still precedes the checkout-local item.
      expect(items.map(i => i.ref)).toEqual([
        'GitHub issue #9', 'GitHub issue #5', 'src/core/y.ts:3',
      ]);
      // The second same-title issue keeps its own tracker metadata — the
      // items are distinct rows, not a merged entry.
      expect(items[0]).toMatchObject({ kind: 'issue', ref: 'GitHub issue #9', labels: ['good first issue'] });
      expect(items[1]).toMatchObject({ kind: 'issue', ref: 'GitHub issue #5' });
      expect(items[1]).not.toHaveProperty('labels');
    });

    it('supplyContributorItems collapses a checkout-local item into a later issue twin regardless of scan order', () => {
      // The production gather emits issues before ROADMAP/TODO rows, but the
      // function takes any candidate list: a local item scanned ahead of the
      // issue describing the same work must still yield one listing — the
      // authoritative issue — never two. The local side consults every issue
      // candidate's title, not only the ones already emitted.
      const items = supplyContributorItems([
        // The checkout-local row scans first here; without the whole-issue
        // title set it would emit, then the issue would emit beside it.
        { title: 'Fix the flaky probe', source: 'src/core/probe.ts:11' },
        { title: 'Fix the flaky probe', source: 'GitHub issue #5', labels: ['good first issue'] },
        // A local item sharing only a non-issue title still emits on its own.
        { title: 'Distinct local work', source: 'ROADMAP.md:3' },
      ], 10);
      expect(items.map(i => i.ref)).toEqual([
        'GitHub issue #5', 'ROADMAP.md:3',
      ]);
      // The surviving item is the issue — tracker metadata, labels and the
      // starter mark — not the weaker local row that named the same work.
      expect(items[0]).toMatchObject({ kind: 'issue', ref: 'GitHub issue #5', goodFirstIssue: true });
      // Order-independence holds in reverse too: issue first collapses the
      // later local twin exactly as before.
      const reversed = supplyContributorItems([
        { title: 'Fix the flaky probe', source: 'GitHub issue #5' },
        { title: 'Fix the flaky probe', source: 'src/core/probe.ts:11' },
      ], 10);
      expect(reversed.map(i => i.ref)).toEqual(['GitHub issue #5']);
    });

    it('supplyContributorItems links checkout-local refs only when they parse as repo paths', () => {
      const items = supplyContributorItems([
        // Windows separators normalize to the repo's forward slashes in the
        // URL while `ref` keeps its emitted spelling.
        { title: 'Windows path', source: 'src\\core\\win.ts:12' },
        // A ref without a line suffix has no anchor to link — absent stays
        // absent rather than guessing a blob URL.
        { title: 'No line', source: 'docs/README.md' },
        // A ref that is not spelled like a repo path earns no url: spaces
        // and `#` never reach a fabricated link.
        { title: 'Spaced path', source: 'docs/my notes.md:4' },
        { title: 'Hash path', source: 'docs/a#b.md:4' },
      ], 10);
      expect(items[0]).toEqual({
        kind: 'todo', ref: 'src\\core\\win.ts:12', title: 'Windows path',
        url: 'https://github.com/ashlrai/phantom/blob/master/src/core/win.ts#L12',
      });
      for (const item of items.slice(1)) expect(item).not.toHaveProperty('url');
    });

    it('supplyContributorItems withholds checkout-local urls only when checkoutItemUrls is false', () => {
      const candidates = [
        { title: 'Issue work', source: 'GitHub issue #70' },
        { title: 'Roadmap work', source: 'ROADMAP.md:4' },
        { title: 'Todo work', source: 'src/core/x.ts:9' },
      ];
      // The default and explicit-true spellings emit the canonical blob URL
      // for checkout-local items exactly as before.
      for (const options of [undefined, {}, { checkoutItemUrls: true }]) {
        const items = supplyContributorItems(candidates, 10, options);
        expect(items.find(i => i.ref === 'ROADMAP.md:4')).toMatchObject({
          url: 'https://github.com/ashlrai/phantom/blob/master/ROADMAP.md#L4',
        });
      }
      // checkoutItemUrls:false withholds the blob URL from checkout-local
      // items only — issue items keep their tracker link, since it names
      // the issue page the scan read rather than the checkout.
      const withheld = supplyContributorItems(candidates, 10, { checkoutItemUrls: false });
      for (const item of withheld.filter(i => i.kind !== 'issue')) {
        expect(item).not.toHaveProperty('url');
      }
      expect(withheld.find(i => i.kind === 'issue')).toMatchObject({
        url: 'https://github.com/ashlrai/phantom/issues/70',
      });
    });

    it('supplyContributorItems emits the activity triple on issue items only, re-validated at emit', () => {
      const items = supplyContributorItems([
        {
          title: 'Fresh issue', source: 'GitHub issue #50',
          createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-02T00:00:00Z', commentCount: 4,
        },
        // Checkout-local work never carries tracker activity — even a
        // hand-built candidate smuggling the fields in emits none.
        { title: 'Roadmap work', source: 'ROADMAP.md:2', createdAt: '2026-12-01T00:00:00Z', commentCount: 9 },
        // A malformed value fails validation field-by-field at emit time too:
        // prose is not a timestamp, an impossible date does not parse, and a
        // negative count is not a count.
        {
          title: 'Bad activity', source: 'GitHub issue #51',
          createdAt: 'yesterday', updatedAt: '2026-13-99T99:99:99Z', commentCount: -2,
        },
      ], 10);
      expect(items[0]).toMatchObject({
        kind: 'issue', ref: 'GitHub issue #50',
        createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-02T00:00:00Z', commentCount: 4,
      });
      expect(items[1]).not.toHaveProperty('createdAt');
      expect(items[1]).not.toHaveProperty('commentCount');
      for (const field of ['createdAt', 'updatedAt', 'commentCount']) {
        expect(items[2]).not.toHaveProperty(field);
      }
    });

    it('supplyContributorItems emits assigned on issue items only, re-validated at emit', () => {
      const items = supplyContributorItems([
        { title: 'Owned issue', source: 'GitHub issue #60', assigned: true },
        // Only a positive true marks: a hand-built candidate carrying any
        // other value emits no mark rather than a guessed verdict.
        { title: 'String flag', source: 'GitHub issue #61', assigned: 'yes' as unknown as boolean },
        { title: 'False flag', source: 'GitHub issue #62', assigned: false },
        // Checkout-local work never carries tracker assignment — even a
        // hand-built candidate smuggling the flag in emits none.
        { title: 'Roadmap work', source: 'ROADMAP.md:2', assigned: true },
      ], 10);
      // The assigned item carries the flagged tier's demotion, so the
      // emit check reads by ref rather than position.
      const byRef = new Map(items.map(item => [item.ref, item]));
      expect(byRef.get('GitHub issue #60')).toMatchObject({ kind: 'issue', assigned: true });
      for (const ref of ['GitHub issue #61', 'GitHub issue #62', 'ROADMAP.md:2']) {
        expect(byRef.get(ref)).not.toHaveProperty('assigned');
      }
    });

    it('supplyContributorItems emits reactionCount on issue items only, re-validated at emit', () => {
      const items = supplyContributorItems([
        { title: 'Reacted issue', source: 'GitHub issue #80', reactionCount: 4 },
        // Only a non-negative safe integer is a count: fractional, negative
        // and non-number values emit no field rather than an unvalidated
        // tracker number.
        { title: 'Fractional count', source: 'GitHub issue #81', reactionCount: 1.5 },
        { title: 'Negative count', source: 'GitHub issue #82', reactionCount: -2 },
        { title: 'String count', source: 'GitHub issue #83', reactionCount: 'many' as unknown as number },
        // A verified zero is real data and emits; checkout-local work never
        // carries tracker reactions — even a hand-built candidate smuggling
        // the field in emits none.
        { title: 'Zero reactions', source: 'GitHub issue #84', reactionCount: 0 },
        { title: 'Roadmap work', source: 'ROADMAP.md:2', reactionCount: 6 },
      ], 10);
      const byRef = new Map(items.map(item => [item.ref, item]));
      expect(byRef.get('GitHub issue #80')).toMatchObject({ kind: 'issue', reactionCount: 4 });
      expect(byRef.get('GitHub issue #84')).toMatchObject({ kind: 'issue', reactionCount: 0 });
      for (const ref of ['GitHub issue #81', 'GitHub issue #82', 'GitHub issue #83', 'ROADMAP.md:2']) {
        expect(byRef.get(ref)).not.toHaveProperty('reactionCount');
      }
    });

    it('supplyContributorItems emits triageHold on issue items only, canonical and sorted', () => {
      const items = supplyContributorItems([
        { title: 'Held issue', source: 'GitHub issue #70', labels: ['agent-ready', 'Needs-Info'] },
        // Both hold labels on one row sort together in canonical lowercase;
        // a case-variant duplicate collapses into the one canonical name.
        { title: 'Double hold', source: 'GitHub issue #71', labels: ['needs-triage', 'NEEDS-TRIAGE', 'needs-info'] },
        // Supply labels without a hold beside them emit no mark. ('good
        // first issue' promotes this item to the starter tier, so the marks
        // are matched by ref, not position.)
        { title: 'Clean issue', source: 'GitHub issue #72', labels: ['good first issue', 'help wanted'] },
        // Checkout-local work never carries tracker labels — even a
        // hand-built candidate smuggling hold spellings in emits none.
        { title: 'Roadmap work', source: 'ROADMAP.md:2', labels: ['needs-info'] },
      ], 10);
      const byRef = new Map(items.map(item => [item.ref, item]));
      expect(byRef.get('GitHub issue #70')).toMatchObject({ kind: 'issue', triageHold: ['needs-info'] });
      expect(byRef.get('GitHub issue #71')).toMatchObject({ kind: 'issue', triageHold: ['needs-info', 'needs-triage'] });
      expect(byRef.get('GitHub issue #72')).not.toHaveProperty('triageHold');
      expect(byRef.get('ROADMAP.md:2')).not.toHaveProperty('triageHold');
      // The hold demotes rather than drops: an issue carrying
      // 'good first issue' beside a hold label emits from the flagged
      // tier — last, behind clean supply — with its mark intact, the same
      // demotion planSupply applies to READY lines.
      const tiered = supplyContributorItems([
        { title: 'Plain work', source: 'GitHub issue #73' },
        { title: 'Held starter', source: 'GitHub issue #74', labels: ['good first issue', 'needs-triage'] },
      ], 10);
      expect(tiered.map(i => i.ref)).toEqual(['GitHub issue #73', 'GitHub issue #74']);
      expect(tiered[1]).toMatchObject({ triageHold: ['needs-triage'] });
    });

    it('supplyContributorItems emits notWorkable on issue items only, canonical and sorted', () => {
      const items = supplyContributorItems([
        { title: 'Marked issue', source: 'GitHub issue #90', labels: ['agent-ready', 'WontFix'] },
        // Both close-out labels on one row sort together in canonical
        // lowercase; a case-variant duplicate collapses into the one
        // canonical name.
        { title: 'Double mark', source: 'GitHub issue #91', labels: ['question', 'DUPLICATE', 'duplicate'] },
        // Supply labels without a close-out mark beside them emit no field.
        { title: 'Clean issue', source: 'GitHub issue #92', labels: ['good first issue', 'help wanted'] },
        // Checkout-local work never carries tracker labels — even a
        // hand-built candidate smuggling close-out spellings in emits none.
        { title: 'Roadmap work', source: 'ROADMAP.md:2', labels: ['wontfix'] },
      ], 10);
      const byRef = new Map(items.map(item => [item.ref, item]));
      expect(byRef.get('GitHub issue #90')).toMatchObject({ kind: 'issue', notWorkable: ['wontfix'] });
      expect(byRef.get('GitHub issue #91')).toMatchObject({ kind: 'issue', notWorkable: ['duplicate', 'question'] });
      expect(byRef.get('GitHub issue #92')).not.toHaveProperty('notWorkable');
      expect(byRef.get('ROADMAP.md:2')).not.toHaveProperty('notWorkable');
      // The mark demotes rather than drops: an issue carrying
      // 'good first issue' beside a close-out label emits from the flagged
      // tier — last, behind clean supply — with its mark intact, the same
      // demotion planSupply applies to READY lines.
      const tiered = supplyContributorItems([
        { title: 'Plain work', source: 'GitHub issue #93' },
        { title: 'Marked starter', source: 'GitHub issue #94', labels: ['good first issue', 'invalid'] },
      ], 10);
      expect(tiered.map(i => i.ref)).toEqual(['GitHub issue #93', 'GitHub issue #94']);
      expect(tiered[1]).toMatchObject({ notWorkable: ['invalid'] });
    });

    it('supplyContributorItems lists good-first-issue items first, stable within each group and bounded after ranking', () => {
      // The maintainer's 'good first issue' mark names small, well-scoped
      // starter work — the start-here tier a first-time contributor should
      // see at the top. It promotes case-insensitively (the same
      // normalization admission uses) and the partition is stable: every
      // other item keeps scan order behind it.
      const items = supplyContributorItems([
        { title: 'Plain issue', source: 'GitHub issue #1' },
        { title: 'Starter issue', source: 'GitHub issue #2', labels: ['agent-ready', 'good first issue'] },
        { title: 'Roadmap work', source: 'ROADMAP.md:3' },
        { title: 'Capitalized starter', source: 'GitHub issue #3', labels: ['Good First Issue'] },
        { title: 'Help wanted', source: 'GitHub issue #4', labels: ['help wanted'] },
        { title: 'Todo work', source: 'src/x.ts:8' },
      ], 10);
      expect(items.map(i => i.ref)).toEqual([
        'GitHub issue #2', 'GitHub issue #3',
        'GitHub issue #1', 'ROADMAP.md:3', 'GitHub issue #4', 'src/x.ts:8',
      ]);
      // The page bound applies after ranking: a starter item that scanned
      // past position n still makes the emitted page, and unlabeled
      // checkout-local work can never carry the mark.
      const bounded = supplyContributorItems([
        { title: 'A', source: 'GitHub issue #10' },
        { title: 'B', source: 'GitHub issue #11' },
        { title: 'C', source: 'GitHub issue #12' },
        { title: 'D', source: 'GitHub issue #13', labels: ['good first issue'] },
      ], 2);
      expect(bounded.map(i => i.ref)).toEqual(['GitHub issue #13', 'GitHub issue #10']);
      expect(bounded[0]!.labels).toEqual(['good first issue']);
    });

    it('supplyContributorItems emits goodFirstIssue as the ranking verdict, case-insensitively', () => {
      // `labels` keeps tracker casing, so a --json consumer that re-derived
      // the starter mark with a case-sensitive `labels` check would miss
      // 'Good First Issue' — the item the ranking promoted. `goodFirstIssue`
      // carries the ranking's own case-insensitive verdict instead, present
      // only when the mark matched and never on a checkout-local item.
      const items = supplyContributorItems([
        { title: 'Lower starter', source: 'GitHub issue #20', labels: ['good first issue'] },
        { title: 'Capitalized starter', source: 'GitHub issue #21', labels: ['Good First Issue'] },
        { title: 'Padded starter', source: 'GitHub issue #22', labels: ['  GOOD FIRST ISSUE  '] },
        { title: 'Plain issue', source: 'GitHub issue #23', labels: ['bug', 'help wanted'] },
        { title: 'Roadmap work', source: 'ROADMAP.md:4' },
      ], 10);
      const byRef = new Map(items.map(item => [item.ref, item]));
      for (const ref of ['GitHub issue #20', 'GitHub issue #21', 'GitHub issue #22']) {
        expect(byRef.get(ref)).toMatchObject({ goodFirstIssue: true });
      }
      // The emitted labels still carry tracker casing — the mark is the
      // normalized verdict, not a rewrite of the label list.
      expect(byRef.get('GitHub issue #21')!.labels).toEqual(['Good First Issue']);
      expect(byRef.get('GitHub issue #23')).not.toHaveProperty('goodFirstIssue');
      expect(byRef.get('ROADMAP.md:4')).not.toHaveProperty('goodFirstIssue');
      // A near-miss label is not the mark: 'good first issue someday' never
      // promotes and never emits the field.
      const near = supplyContributorItems([
        { title: 'Near miss', source: 'GitHub issue #24', labels: ['good first issue someday'] },
      ], 5);
      expect(near[0]).not.toHaveProperty('goodFirstIssue');
    });

    it('supplyContributorItems ranks landedRefs items behind clean supply, starter-first within each tier', () => {
      // The same landed-work demotion planSupply applies to READY lines: an
      // item whose issue a merged pull request referenced may be partly or
      // fully on master, so it trails every verified-clean item — a landed
      // starter never outranks clean ordinary work — and nothing drops: the
      // landed item still emits, last, when clean supply runs short.
      const items = supplyContributorItems([
        { title: 'Landed starter', source: 'GitHub issue #1', labels: ['good first issue'], landedRefs: [9001] },
        { title: 'Clean ordinary', source: 'GitHub issue #2' },
        { title: 'Clean starter', source: 'GitHub issue #3', labels: ['good first issue'] },
        { title: 'Landed ordinary', source: 'GitHub issue #4', landedRefs: [9002, 9003] },
        { title: 'Roadmap work', source: 'ROADMAP.md:5' },
      ], 10);
      expect(items.map(i => i.ref)).toEqual([
        'GitHub issue #3', 'GitHub issue #2', 'ROADMAP.md:5',
        'GitHub issue #1', 'GitHub issue #4',
      ]);
      // The bound applies after the landed demotion: clean supply fills the
      // page first, so a landed item beyond it never emits.
      const bounded = supplyContributorItems([
        { title: 'Landed work', source: 'GitHub issue #5', landedRefs: [9004] },
        { title: 'First clean', source: 'GitHub issue #6' },
        { title: 'Second clean', source: 'GitHub issue #7' },
      ], 2);
      expect(bounded.map(i => i.ref)).toEqual(['GitHub issue #6', 'GitHub issue #7']);
      // An empty or invalid refs list is no landed verdict: the item stays
      // clean and unmarked, the same unknown-stays-unknown rule.
      const clean = supplyContributorItems([
        { title: 'Empty refs', source: 'GitHub issue #8', landedRefs: [] },
        { title: 'Bad refs', source: 'GitHub issue #9', landedRefs: [0, -4] },
      ], 5);
      expect(clean.map(i => i.ref)).toEqual(['GitHub issue #8', 'GitHub issue #9']);
      // Dedupe still resolves in scan order before the tier split: a
      // checkout-local item sharing a landed issue's title collapses into
      // it — the issue scanned first — so the same work never lists twice.
      const deduped = supplyContributorItems([
        { title: 'Same work', source: 'GitHub issue #10', landedRefs: [9005] },
        { title: 'Same work', source: 'ROADMAP.md:9' },
      ], 5);
      expect(deduped.map(i => i.ref)).toEqual(['GitHub issue #10']);
    });

    it('supplyContributorItems ranks tracker-flagged items behind clean and landed supply', () => {
      // The same vetting demotion planSupply applies to READY lines, read
      // off the item's own emitted marks: assigned, locked, a triage hold
      // or a not-workable label flags weaker supply that demotes rather
      // than drops — trailing even possibly-landed work — the starter
      // promotion composes inside the flagged tier, and a flagged+landed
      // item lands in the flagged tier, never the landed one.
      const items = supplyContributorItems([
        { title: 'Flagged starter', source: 'GitHub issue #1', labels: ['good first issue', 'wontfix'] },
        { title: 'Landed ordinary', source: 'GitHub issue #2', landedRefs: [9001] },
        { title: 'Clean ordinary', source: 'GitHub issue #3' },
        { title: 'Clean starter', source: 'GitHub issue #4', labels: ['good first issue'] },
        { title: 'Assigned work', source: 'GitHub issue #5', assigned: true },
        { title: 'Held landed work', source: 'GitHub issue #6', labels: ['needs-info'], landedRefs: [9002] },
        { title: 'Roadmap work', source: 'ROADMAP.md:7' },
      ], 10);
      expect(items.map(i => i.ref)).toEqual([
        'GitHub issue #4', 'GitHub issue #3', 'ROADMAP.md:7',
        'GitHub issue #2',
        'GitHub issue #1', 'GitHub issue #5', 'GitHub issue #6',
      ]);
      // The flagged items keep their marks — the fields a --json consumer
      // reads are the same verdict that placed them in the tier.
      const byRef = new Map(items.map(item => [item.ref, item]));
      expect(byRef.get('GitHub issue #1')).toMatchObject({ goodFirstIssue: true, notWorkable: ['wontfix'] });
      expect(byRef.get('GitHub issue #5')).toMatchObject({ assigned: true });
      // #6's landedRefs is command-layer evidence — the item itself carries
      // only the vetting mark that placed it in the flagged tier.
      expect(byRef.get('GitHub issue #6')).toMatchObject({ triageHold: ['needs-info'] });
      expect(byRef.get('GitHub issue #6')).not.toHaveProperty('landedRefs');
      // The bound applies after the flagged demotion: flagged supply fills
      // the page only when cleaner tiers run short — and never drops.
      const bounded = supplyContributorItems([
        { title: 'Flagged work', source: 'GitHub issue #7', locked: true },
        { title: 'First clean', source: 'GitHub issue #8' },
        { title: 'Second clean', source: 'GitHub issue #9' },
      ], 2);
      expect(bounded.map(i => i.ref)).toEqual(['GitHub issue #8', 'GitHub issue #9']);
      // A smuggled mark on a checkout-local candidate never flags it: the
      // emit gates every vetting mark on the issue row, so the item reads
      // clean and keeps scan order ahead of the issue.
      const local = supplyContributorItems([
        { title: 'Local work', source: 'ROADMAP.md:2', labels: ['wontfix'], assigned: true },
        { title: 'Issue work', source: 'GitHub issue #10' },
      ], 5);
      expect(local.map(i => i.ref)).toEqual(['ROADMAP.md:2', 'GitHub issue #10']);
      expect(local[0]).not.toHaveProperty('notWorkable');
      expect(local[0]).not.toHaveProperty('assigned');
    });

    it('contributorItemFlagged reads an empty mark list as no mark, agreeing with supplyVettingMarks', () => {
      // The item-level verdict shares supplyVettingMarks' `.length > 0`
      // reading of the mark arrays: `triageHold: []` or `notWorkable: []`
      // carries zero marks, so it must not flag the item into the demoted
      // tier — the same verdict a candidate with no marks gets. Only a
      // non-empty list, `assigned` or `locked` flags.
      const item = (marks: Partial<SupplyContributorItem>): SupplyContributorItem =>
        ({ kind: 'issue', ref: 'GitHub issue #1', title: 'Work', ...marks });
      expect(contributorItemFlagged(item({}))).toBe(false);
      expect(contributorItemFlagged(item({ triageHold: [] }))).toBe(false);
      expect(contributorItemFlagged(item({ notWorkable: [] }))).toBe(false);
      expect(contributorItemFlagged(item({ triageHold: [], notWorkable: [] }))).toBe(false);
      expect(contributorItemFlagged(item({ triageHold: ['needs-info'] }))).toBe(true);
      expect(contributorItemFlagged(item({ notWorkable: ['wontfix'] }))).toBe(true);
      expect(contributorItemFlagged(item({ assigned: true }))).toBe(true);
      expect(contributorItemFlagged(item({ locked: true }))).toBe(true);
      expect(contributorItemFlagged(item({ assigned: false, triageHold: [] }))).toBe(false);
      // The verdict agrees with the candidate-level marks on the same
      // evidence: every mark supplyVettingMarks reports flags the emitted
      // item, and a clean candidate's item stays clean.
      const cases: Array<{ candidate: SupplyCandidate; item: SupplyContributorItem }> = [
        { candidate: { title: 'Clean', source: 'GitHub issue #2' }, item: item({}) },
        { candidate: { title: 'Held', source: 'GitHub issue #3', labels: ['needs-info'] }, item: item({ triageHold: ['needs-info'] }) },
        { candidate: { title: 'Owned', source: 'GitHub issue #4', assigned: true }, item: item({ assigned: true }) },
        { candidate: { title: 'Rejected', source: 'GitHub issue #5', labels: ['wontfix'] }, item: item({ notWorkable: ['wontfix'] }) },
      ];
      for (const { candidate, item: emitted } of cases) {
        expect(contributorItemFlagged(emitted)).toBe(supplyVettingMarks(candidate) !== null);
      }
      // And end-to-end: an item emitted by supplyContributorItems lands in
      // the flagged tier exactly when contributorItemFlagged says so — an
      // empty-array item would otherwise demote clean supply to last.
      const emitted = supplyContributorItems([
        { title: 'Clean work', source: 'GitHub issue #6' },
        { title: 'Held work', source: 'GitHub issue #7', labels: ['needs-triage'] },
      ], 5);
      expect(emitted.map(i => i.ref)).toEqual(['GitHub issue #6', 'GitHub issue #7']);
      expect(contributorItemFlagged(emitted[0]!)).toBe(false);
      expect(contributorItemFlagged(emitted[1]!)).toBe(true);
    });
  });
});

describe('checkout remote repos', () => {
  const writeCheckout = (config: string): string => {
    const dir = mkdtempSync(join(tmpdir(), 'supply-git-'));
    mkdirSync(join(dir, '.git'));
    writeFileSync(join(dir, '.git', 'config'), config);
    return dir;
  };

  it('remoteUrlsFromConfig collects every remote url and pushurl, gated by section', () => {
    const text = [
      '[core]',
      '\trepositoryformatversion = 0',
      '[remote "origin"]',
      '\turl = https://github.com/ashlrai/phantom',
      '\tfetch = +refs/heads/*:refs/remotes/origin/*',
      '[remote "fork"]',
      '\turl = git@github.com:contributor/phantom.git',
      '\tpushurl = https://github.com/contributor/phantom',
      '[branch "main"]',
      '\tremote = origin',
      // A [url ...] insteadOf section is not a remote — its keys never count.
      '[url "https://github.com/"]',
      '\tinsteadOf = gh:',
    ].join('\n');
    expect(remoteUrlsFromConfig(text)).toEqual([
      'https://github.com/ashlrai/phantom',
      'git@github.com:contributor/phantom.git',
      'https://github.com/contributor/phantom',
    ]);
  });

  it('checkoutRemoteRepos resolves every remote to distinct owner/name, sorted and deduped', () => {
    const dir = writeCheckout([
      '[remote "origin"]',
      '\turl = https://github.com/contributor/phantom',
      '[remote "upstream"]',
      '\turl = git@github.com:ashlrai/phantom.git',
      // A case-variant spelling of the same repo dedupes into one entry.
      '[remote "mirror"]',
      '\turl = https://github.com/AshlrAI/Phantom',
      '\tpushurl = https://github.com/ashlrai/phantom',
      // A non-GitHub remote resolves to no owner/name and drops out.
      '[remote "gitlab"]',
      '\turl = https://gitlab.com/some/phantom',
    ].join('\n'));
    try {
      expect(checkoutRemoteRepos(dir)).toEqual(['ashlrai/phantom', 'contributor/phantom']);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('checkoutRemoteRepos returns empty on no git, no remotes or only foreign remotes', () => {
    // No .git at all — a tarball or copied tree has no remote evidence.
    const plain = mkdtempSync(join(tmpdir(), 'supply-plain-'));
    try { expect(checkoutRemoteRepos(plain)).toEqual([]); }
    finally { rmSync(plain, { recursive: true, force: true }); }
    // A .git whose config names no remote sections.
    const bare = writeCheckout('[core]\n\tbare = false\n');
    try { expect(checkoutRemoteRepos(bare)).toEqual([]); }
    finally { rmSync(bare, { recursive: true, force: true }); }
    // Only non-GitHub remotes resolve to no owner/name.
    const foreign = writeCheckout('[remote "origin"]\n\turl = https://gitlab.com/x/phantom\n');
    try { expect(checkoutRemoteRepos(foreign)).toEqual([]); }
    finally { rmSync(foreign, { recursive: true, force: true }); }
  });
});
