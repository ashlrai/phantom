import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildLeverageMix, classifyLeverage, readLeverageMix } from '../src/core/metrics/leverage-mix.js';
import { renderDashboard } from '../src/core/metrics/dashboard.js';
import { cmdMetrics } from '../src/cli/metrics.js';
import { rollup } from '../src/core/metrics/scoring.js';
import * as taskCheck from '../src/cli/fleet-task-check.js';

const fixtures = [
  { paths: ['test/a.test.ts'], job: 'RQ-FIX', expected: 'test-only' },
  { paths: ['src/a.spec.ts', 'test/b.ts'], job: null, expected: 'test-only' },
  { paths: ['docs/guide.md'], job: null, expected: 'docs' },
  { paths: ['README.md', 'test/a.test.ts'], job: null, expected: 'docs' },
  { paths: ['src/app.ts'], job: 'RQ-ADD-PANEL', expected: 'feature' },
  { paths: ['src/app.ts'], job: 'RQ-FEATURE', expected: 'feature' },
  { paths: ['src/core/fleet/digest.ts'], job: null, expected: 'fleet/self-improvement' },
  { paths: ['src/app.ts'], job: 'RQ-QUEUE-IMPROVE', expected: 'fleet/self-improvement' },
  { paths: ['src/app.ts'], job: 'RQ-FIX-BUG', expected: 'fix' },
  { paths: [], job: null, expected: 'unknown' },
] as const;

describe('merged PR leverage mix', () => {
  it('classifies ten representative PRs with explicit precedence', () => {
    for (const fixture of fixtures) expect(classifyLeverage(fixture.paths, fixture.job)).toBe(fixture.expected);
  });
  it('reads PR titles as intent evidence when paths are absent', () => {
    expect(classifyLeverage([], 'RQ-DVL-RSI-123')).toBe('fleet/self-improvement');
    expect(classifyLeverage([], 'RQ-DVL-RSI-123', 'feat(rsi): journal the probe into improve discover')).toBe('fleet/self-improvement');
    expect(classifyLeverage([], 'RQ-DVL-BUS-9', 'fix(bus): retry dead-letter delivery')).toBe('fleet/self-improvement');
    expect(classifyLeverage([], 'RQ-OTHER-3', 'feat: add panel to the dashboard')).toBe('feature');
    expect(classifyLeverage([], 'RQ-OTHER-4', 'fix(cli): repair the crash on launch')).toBe('fix');
    expect(classifyLeverage([], null, 'docs: update the router queue guide')).toBe('docs');
    expect(classifyLeverage([], 'RQ-DOCS-GUIDE', null)).toBe('docs');
    expect(classifyLeverage([], 'RQ-OTHER-5', 'feat(ui): add docs link to settings')).toBe('feature');
    expect(classifyLeverage(['test/a.test.ts'], null, 'feat: add coverage')).toBe('test-only');
    expect(classifyLeverage(['src/app.ts'], null, 'docs: typo')).toBe('unknown');
    expect(classifyLeverage([], 'RQ-MISC-6', null)).toBe('unknown');
  });
  it('exposes the report through the metrics CLI', async () => {
    const output: string[] = [];
    expect(await cmdMetrics(['leverage-mix', '--json'], { out: s => output.push(s), err: s => output.push(s) })).toBe(0);
    expect(JSON.parse(output[0]!).schema).toBe('metrics.leverage-mix.v1');
    expect(await cmdMetrics(['leverage-mix', '--bad'], { out: () => {}, err: () => {} })).toBe(2);
  });
  it('joins fleet merges to file evidence, includes unknowns and renders the share', () => {
    const now = Date.parse('2026-11-09T12:00:00Z');
    const jobs = fixtures.map((f, i) => JSON.stringify({ event: 'outcome', state: 'MERGED', ts: '2026-11-09T11:00:00Z', url: `https://github.com/ashlrai/phantom/pull/${i + 1}`, job: f.job })).join('\n');
    const prs = JSON.stringify(fixtures.map((f, i) => ({ url: `https://github.com/ashlrai/phantom/pull/${i + 1}`, mergedAt: '2026-11-09T11:00:00Z', files: f.paths })));
    const report = buildLeverageMix(jobs, prs, now);
    expect(report.total).toBe(10);
    expect(report.classes.map(c => c.count)).toEqual([2, 2, 2, 2, 1, 1]);
    expect(report.improvedShare).toBe(0.5);
    const html = renderDashboard(rollup([]), undefined, '2026-11-09T12:00:00Z', report);
    expect(html).toContain('50% of merges are known to have improved the product or fleet');
    expect(html).toContain('Merge mix by class');
    expect(buildLeverageMix(null, prs, now).total).toBeNull();
    expect(buildLeverageMix('', null, now).improvedShare).toBeNull();
    expect(buildLeverageMix(JSON.stringify({ event: 'outcome', state: 'MERGED', ts: '2026-11-09T11:00:00Z', job: 'RQ-OTHER' }), null, now).improvedShare).toBeNull();
  });
  it('classifies pathless merges on exported PR titles', () => {
    const now = Date.parse('2026-11-09T12:00:00Z');
    const rows = [
      { job: 'RQ-DVL-RSI-1', title: 'feat(rsi): journal the probe into improve discover' },
      { job: 'RQ-DVL-BUS-2', title: 'fix(bus): retry dead-letter delivery' },
      { job: 'RQ-OTHER-3', title: 'feat: add panel to the dashboard' },
      { job: null, title: 'docs: update the router queue guide' },
      { job: 'RQ-MISC-4', title: null },
    ];
    const jobs = rows.map((r, i) => JSON.stringify({ event: 'outcome', state: 'MERGED', ts: '2026-11-09T11:00:00Z', url: `https://github.com/ashlrai/phantom/pull/${i + 1}`, job: r.job })).join('\n');
    const prs = JSON.stringify(rows.map((r, i) => ({ url: `https://github.com/ashlrai/phantom/pull/${i + 1}`, mergedAt: '2026-11-09T11:00:00Z', title: r.title })));
    const report = buildLeverageMix(jobs, prs, now);
    expect(report.total).toBe(5);
    expect(report.classes.map(c => c.count)).toEqual([0, 1, 1, 2, 0, 1]);
    expect(report.improvedShare).toBe(0.6);
    expect(report.sources.pullRequests).toBe('available');
  });
  it('reports jobsTruncated only for a bounded tail read', () => {
    const jobs = JSON.stringify({ event: 'outcome', state: 'MERGED', ts: '2026-11-09T11:00:00Z', job: 'RQ-FIX-BUG', url: 'https://github.com/ashlrai/phantom/pull/1' });
    const now = Date.parse('2026-11-09T12:00:00Z');
    expect(buildLeverageMix(jobs, null, now).sources.jobsTruncated).toBe(false);
    expect(buildLeverageMix({ text: jobs, truncated: true }, null, now).sources).toMatchObject({ jobs: 'available', jobsTruncated: true });
    expect(buildLeverageMix(null, null, now).sources.jobsTruncated).toBe(false);
  });
  it('excludes merges the standing revert set records and reports the count', () => {
    const now = Date.parse('2026-11-09T12:00:00Z');
    const jobs = fixtures.map((f, i) => JSON.stringify({ event: 'outcome', state: 'MERGED', ts: '2026-11-09T11:00:00Z', url: `https://github.com/ashlrai/phantom/pull/${i + 1}`, job: f.job })).join('\n');
    const prs = JSON.stringify(fixtures.map((f, i) => ({ url: `https://github.com/ashlrai/phantom/pull/${i + 1}`, mergedAt: '2026-11-09T11:00:00Z', files: f.paths })));
    // pull/1 (test-only) and pull/3 (docs) stand recorded as reverted.
    const report = buildLeverageMix(jobs, prs, now, new Set(['ashlrai/phantom#1', 'ashlrai/phantom#3']));
    expect(report.reverted).toBe(2);
    expect(report.total).toBe(8);
    expect(report.classes.map(c => c.count)).toEqual([1, 1, 2, 2, 1, 1]);
    expect(report.improvedShare).toBe(0.625);
    // No join supplied: every merge counts and reverted stays unreported.
    expect(buildLeverageMix(jobs, prs, now).reverted).toBeNull();
    expect(buildLeverageMix(jobs, prs, now, null).reverted).toBeNull();
    expect(buildLeverageMix(jobs, prs, now, new Set()).reverted).toBe(0);
    // A missing ledger measures nothing: reverted stays unreported, not zero.
    expect(buildLeverageMix(null, prs, now, new Set(['ashlrai/phantom#1'])).reverted).toBeNull();
  });
  it('counts recorded red-master culprits as held merges and reports them under brokeMaster', () => {
    const now = Date.parse('2026-11-09T12:00:00Z');
    const jobs = fixtures.map((f, i) => JSON.stringify({ event: 'outcome', state: 'MERGED', ts: '2026-11-09T11:00:00Z', url: `https://github.com/ashlrai/phantom/pull/${i + 1}`, job: f.job })).join('\n');
    const prs = JSON.stringify(fixtures.map((f, i) => ({ url: `https://github.com/ashlrai/phantom/pull/${i + 1}`, mergedAt: '2026-11-09T11:00:00Z', files: f.paths })));
    // No join supplied: every merge counts and brokeMaster stays unreported.
    expect(buildLeverageMix(jobs, prs, now).brokeMaster).toBeNull();
    expect(buildLeverageMix(jobs, prs, now, null, null).brokeMaster).toBeNull();
    // An empty standing set is a measured join: nothing recorded as a culprit.
    expect(buildLeverageMix(jobs, prs, now, new Set(), new Set()).brokeMaster).toBe(0);
    // pull/2 (test-only) and pull/5 (feature) stand recorded as culprits: they
    // stay counted in their classes and the advisory count names them.
    const report = buildLeverageMix(jobs, prs, now, new Set(), new Set(['ashlrai/phantom#2', 'ashlrai/phantom#5']));
    expect(report.brokeMaster).toBe(2);
    expect(report.total).toBe(10);
    expect(report.classes.map(c => c.count)).toEqual([2, 2, 2, 2, 1, 1]);
    // A merge recorded as both reverted and a culprit discounts as reverted —
    // the undo is the stronger verdict — and never double-reports as breakage.
    const both = buildLeverageMix(jobs, prs, now, new Set(['ashlrai/phantom#2']), new Set(['ashlrai/phantom#2', 'ashlrai/phantom#5']));
    expect(both.reverted).toBe(1);
    expect(both.brokeMaster).toBe(1);
    expect(both.total).toBe(9);
    // A missing ledger measures nothing: brokeMaster stays unreported, not zero.
    expect(buildLeverageMix(null, prs, now, new Set(), new Set(['ashlrai/phantom#2'])).brokeMaster).toBeNull();
  });
  it('reads the newest bounded tail of an oversized jobs ledger', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'leverage-mix-tail-'));
    mkdirSync(join(dir, 'metrics'));
    const limit = 16 * 1024 * 1024;
    const now = Date.now();
    const recent = JSON.stringify({ event: 'outcome', state: 'MERGED', job: 'RQ-FIX-BUG', ts: new Date(now - 60_000).toISOString(), url: 'https://github.com/ashlrai/phantom/pull/902' });
    writeFileSync(join(dir, 'metrics', 'jobs.jsonl'), 'HEAD-SENTINEL\n' + 'A'.repeat(limit) + '\n' + recent + '\n');
    const report = await readLeverageMix({ runsDir: dir, now });
    expect(report.sources).toMatchObject({ jobs: 'available', jobsTruncated: true });
    expect(report.total).toBe(1);
    expect(report.classes.find(c => c.name === 'fix')?.count).toBe(1);
  });
  it('reads the fleet eval-prs export by default and honors an explicit --prs', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'leverage-mix-prs-'));
    mkdirSync(join(dir, 'metrics'));
    const now = Date.now();
    const ts = new Date(now - 60_000).toISOString();
    writeFileSync(join(dir, 'metrics', 'jobs.jsonl'), JSON.stringify({ event: 'outcome', state: 'MERGED', ts, job: 'RQ-MISC-9', url: 'https://github.com/ashlrai/phantom/pull/77' }) + '\n');
    const bare = mkdtempSync(join(tmpdir(), 'leverage-mix-bare-'));
    mkdirSync(join(bare, 'metrics'));
    writeFileSync(join(bare, 'metrics', 'jobs.jsonl'), JSON.stringify({ event: 'outcome', state: 'MERGED', ts, job: 'RQ-MISC-9', url: 'https://github.com/ashlrai/phantom/pull/77' }) + '\n');
    const missing = await readLeverageMix({ runsDir: bare, now });
    expect(missing.sources.pullRequests).toBe('missing');
    expect(missing.classes.find(c => c.name === 'unknown')?.count).toBe(1);
    writeFileSync(join(dir, 'metrics', 'eval-prs.json'), JSON.stringify([{ url: 'https://github.com/ashlrai/phantom/pull/77', number: 77, title: 'docs: fleet merge mix evidence', state: 'MERGED', mergedAt: ts }]));
    const report = await readLeverageMix({ runsDir: dir, now });
    expect(report.sources.pullRequests).toBe('available');
    expect(report.classes.find(c => c.name === 'docs')?.count).toBe(1);
    writeFileSync(join(dir, 'metrics', 'custom-prs.json'), JSON.stringify([{ url: 'https://github.com/ashlrai/phantom/pull/77', number: 77, title: 'feat: explicit override evidence', state: 'MERGED', mergedAt: ts }]));
    const override = await readLeverageMix({ runsDir: dir, now, prsPath: join(dir, 'metrics', 'custom-prs.json') });
    expect(override.classes.find(c => c.name === 'feature')?.count).toBe(1);
    expect(override.classes.find(c => c.name === 'docs')?.count).toBe(0);
  });
  it('honors an injected standing revert set and reports reverted merges', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'leverage-mix-revert-'));
    mkdirSync(join(dir, 'metrics'));
    const now = Date.now();
    const ts = new Date(now - 60_000).toISOString();
    const jobs = [
      JSON.stringify({ event: 'outcome', state: 'MERGED', ts, job: 'RQ-DVL-FLEET-7', url: 'https://github.com/ashlrai/phantom/pull/7' }),
      JSON.stringify({ event: 'outcome', state: 'MERGED', ts, job: 'RQ-MISC-8', url: 'https://github.com/ashlrai/phantom/pull/8' }),
    ].join('\n');
    const joined = await readLeverageMix({ runsDir: dir, now, jobs, revertedPrKeys: new Set(['ashlrai/phantom#7']) });
    expect(joined.reverted).toBe(1);
    expect(joined.total).toBe(1);
    // Default resolution in the hermetic home finds no recorded reverts.
    const plain = await readLeverageMix({ runsDir: dir, now, jobs });
    expect(plain.reverted).toBe(0);
    expect(plain.total).toBe(2);
    const off = await readLeverageMix({ runsDir: dir, now, jobs, revertedPrKeys: null });
    expect(off.reverted).toBeNull();
    expect(off.total).toBe(2);
  });
  it('annotates recorded red-master culprits and honors injected keys', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'leverage-mix-break-'));
    mkdirSync(join(dir, 'metrics'));
    const now = Date.now();
    const ts = new Date(now - 60_000).toISOString();
    const jobs = [
      JSON.stringify({ event: 'outcome', state: 'MERGED', ts, job: 'RQ-DVL-FLEET-7', url: 'https://github.com/ashlrai/phantom/pull/7' }),
      JSON.stringify({ event: 'outcome', state: 'MERGED', ts, job: 'RQ-MISC-8', url: 'https://github.com/ashlrai/phantom/pull/8' }),
    ].join('\n');
    // No red-master journal under this runs dir: breakage is unreported, not zero.
    const plain = await readLeverageMix({ runsDir: dir, now, jobs });
    expect(plain.brokeMaster).toBeNull();
    // An injected standing set annotates the recorded merge without discounting it.
    const joined = await readLeverageMix({ runsDir: dir, now, jobs, breakagePrKeys: new Set(['ashlrai/phantom#7']) });
    expect(joined.brokeMaster).toBe(1);
    expect(joined.total).toBe(2);
    // Explicit null disables the join: brokeMaster stays unreported.
    const off = await readLeverageMix({ runsDir: dir, now, jobs, breakagePrKeys: null });
    expect(off.brokeMaster).toBeNull();
    expect(off.total).toBe(2);
  });
});

describe('merges metrics CLI', () => {
  afterEach(() => vi.restoreAllMocks());

  it.each([
    { ledger: null, known: false, text: 'Merge metrics: unknown' },
    { ledger: '', known: true, text: 'No merges in the last 24 hours' },
    { ledger: 'merged', known: true, text: 'work: 1 merges' },
  ])('reports $text in text and JSON', async ({ ledger, known, text }) => {
    const row = JSON.stringify({ event: 'outcome', state: 'MERGED', job: 'RQ-FIX', lane: 'work', ts: new Date().toISOString() });
    const read = vi.spyOn(taskCheck, 'readTaskCheckJobs').mockResolvedValue(ledger === 'merged' ? row : ledger);
    const io = { out: vi.fn(), err: vi.fn() };
    expect(await cmdMetrics(['merges'], io)).toBe(0);
    expect(io.out).toHaveBeenCalledExactlyOnceWith(text);
    io.out.mockClear();
    expect(await cmdMetrics(['merges', '--json'], io)).toBe(0);
    expect(io.out).toHaveBeenCalledTimes(1);
    const report = JSON.parse(io.out.mock.calls[0]![0]);
    expect(report).toMatchObject({ schema: 'metrics.merges.v1', known, windowHours: 24 });
    expect(report.lanes?.length ?? null).toBe(ledger === null ? null : ledger === '' ? 0 : 1);
    if (ledger === 'merged') expect(report.lanes[0].buckets.reduce((sum: number, bucket: { merges: number }) => sum + bucket.merges, 0)).toBe(1);
    expect(read).toHaveBeenCalledTimes(2);
    expect(io.err).not.toHaveBeenCalled();
  });

  it('rejects extra merge arguments before reading the ledger', async () => {
    const read = vi.spyOn(taskCheck, 'readTaskCheckJobs');
    const io = { out: vi.fn(), err: vi.fn() };
    expect(await cmdMetrics(['merges', '--bad'], io)).toBe(2);
    expect(io.err).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('Usage: phm metrics'));
    expect(io.out).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
  });
});
