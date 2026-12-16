import { describe, expect, it } from 'vitest';
import { cmdMetrics } from '../src/cli/metrics.js';
import { parseRouterFeed, rankTemplates, type RouterFeed, type RouterJob } from '../src/core/metrics/templates.js';

function jobs(prefix: string, outcomes: RouterJob['outcome'][], score = 2, version = 'shared-v1'): RouterJob[] {
  return outcomes.map((outcome, i) => ({
    jobId: `${prefix}-${i}`, outcome, tokens: 100,
    ...(outcome === 'merged' ? { impact: { score, version } } : {}),
  }));
}

const feed = (rows: RouterJob[]): RouterFeed => ({ schemaVersion: 1, available: true, jobs: rows });
const fiveMerges: RouterJob['outcome'][] = Array(5).fill('merged');

describe('router template metrics', () => {
  it('groups families, excludes pending jobs, and requires five completed jobs', () => {
    const report = rankTemplates(feed([
      ...jobs('rq-plan', ['empty', 'empty', 'empty', 'empty', 'pending']),
      ...jobs('LAND-RECUT', ['pending']),
      ...jobs('RADAR-CHECK', ['pending']),
    ]));
    expect(report.templates).toMatchObject([
      { template: 'LAND-RECUT-*', mergeRate: null },
      { template: 'RADAR-*', mergeRate: null },
      { template: 'RQ-PLAN-*', completed: 4, pending: 1, emptyRate: 1, recommendation: 'insufficient-sample' },
    ]);
    expect(report.rankings.mergeRate).toEqual([]);
  });

  it('applies the advisory threshold strictly to empty and combined rates', () => {
    const rows = [
      ...jobs('RQ-GUARD', ['empty', 'empty', 'failed', 'incomplete', 'merged']),
      ...jobs('RQ-PLAN', ['empty', 'incomplete', 'merged', 'merged', 'merged']),
      ...jobs('RADAR', ['empty', 'incomplete', 'incomplete', ...Array<RouterJob['outcome']>(7).fill('merged')]),
    ];
    expect(rankTemplates(feed(rows)).templates.map(row => row.recommendation)).toEqual([
      'keep', 'retire-or-rewrite', 'rewrite',
    ]);
  });

  it('counts all completed tokens and ranks productivity independently from merge rate', () => {
    const rows = [
      ...jobs('RQ-PLAN', fiveMerges),
      ...jobs('RQ-FIXUP', ['merged', 'merged', 'failed', 'empty', 'incomplete', 'pending'], 10),
    ];
    const report = rankTemplates(feed(rows));
    expect(report.templates[0]).toMatchObject({ tokens: 500, mergedImpact: 20, mergedImpactPerMillionTokens: 40_000 });
    expect(report.rankings.mergedImpactPerToken).toEqual(['RQ-FIXUP-*', 'RQ-PLAN-*']);
    expect(report.rankings.mergeRate).toEqual(['RQ-PLAN-*', 'RQ-FIXUP-*']);
    expect(rankTemplates(feed([...rows].reverse()))).toEqual(report);
  });

  it.each([
    ['missing tokens', (rows: RouterJob[]) => { delete rows[0].tokens; }],
    ['missing receipt', (rows: RouterJob[]) => { delete rows[0].impact; }],
    ['mixed receipts', (rows: RouterJob[]) => { rows[0].impact = { score: 2, version: 'v2' }; }],
    ['zero tokens', (rows: RouterJob[]) => { rows.forEach(row => { row.tokens = 0; }); }],
    ['overflow', (rows: RouterJob[]) => { rows[0].impact = { score: Number.MAX_VALUE, version: 'shared-v1' }; }],
  ] as const)('withholds productivity for %s without losing merge rates', (_label, mutate) => {
    const rows = jobs('RADAR', fiveMerges);
    mutate(rows);
    expect(rankTemplates(feed(rows)).rankings).toMatchObject({ mergedImpactPerToken: [], mergeRate: ['RADAR-*'] });
  });

  it('suppresses cross-version comparisons but retains measured zero scores', () => {
    const zero = jobs('RADAR', fiveMerges, 0);
    expect(rankTemplates(feed(zero)).templates[0].mergedImpactPerMillionTokens).toBe(0);
    expect(rankTemplates(feed(zero)).rankings.mergedImpactPerToken).toEqual(['RADAR-*']);
    const incompatible = jobs('RQ-PLAN', fiveMerges, 2, 'v2');
    expect(rankTemplates(feed([...zero, ...incompatible])).rankings.mergedImpactPerToken).toEqual([]);
    incompatible.forEach(row => { row.tokens = 0; });
    expect(rankTemplates(feed([...zero, ...incompatible])).rankings.mergedImpactPerToken).toEqual(['RADAR-*']);
  });

  it('rejects invalid snapshots and case-insensitive duplicate IDs', () => {
    for (const input of [null, {}, { ...feed(jobs('RADAR', fiveMerges)), available: false },
      feed([...jobs('radar', ['failed']), ...jobs('RADAR', ['merged'])]),
      feed(jobs('RADAR/path', ['empty'])),
      feed([{ jobId: 'RADAR-X\n', outcome: 'empty' }]),
      feed([{ jobId: 'RADAR-X', outcome: 'empty', tokens: -1 }]),
      feed([{ jobId: 'RADAR-X', outcome: 'merged', impact: { score: NaN, version: 'v1' } }]),
    ]) {
      expect(() => parseRouterFeed(input)).toThrow();
    }
  });

  it('dispatches help and JSON through the metrics command without reading stdin by default', async () => {
    const out: string[] = [];
    let reads = 0;
    const io = {
      out: (line: string) => { out.push(line); }, err: (line: string) => { throw new Error(line); },
      stdin: { async *[Symbol.asyncIterator]() { reads++; yield JSON.stringify(feed(jobs('RADAR', ['empty']))); } },
    };
    expect(await cmdMetrics(['templates', '--json'], io)).toBe(0);
    expect(JSON.parse(out.pop()!)).toMatchObject({ source: 'unavailable', templates: [] });
    expect(await cmdMetrics(['templates', '--help'], io)).toBe(0);
    expect(out.pop()).toContain('Usage: phm metrics templates');
    expect(reads).toBe(0);
    expect(await cmdMetrics(['--json', 'templates', '--stdin'], io)).toBe(0);
    expect(JSON.parse(out.pop()!)).toMatchObject({ source: 'available', templates: [{ template: 'RADAR-*' }] });
    expect(reads).toBe(1);
    expect(out).toEqual([]);
  });

  it.each(['invalid JSON', 'oversized input'])('returns a single sanitized error for %s', async label => {
    const input = label === 'invalid JSON' ? 'PRIVATE INVALID JSON' : Buffer.alloc(16 * 1024 * 1024 + 1);
    const out: string[] = [];
    const io = {
      out: (line: string) => { out.push(line); }, err: (line: string) => { throw new Error(line); },
      stdin: { async *[Symbol.asyncIterator]() { yield input; } },
    };
    expect(await cmdMetrics(['templates', '--stdin', '--json'], io)).toBe(2);
    expect(out.map(line => JSON.parse(line))).toEqual([{ error: 'Invalid router snapshot' }]);
  });

  it('counts failed jobs as completed and reports them in JSON and text', async () => {
    const rows = jobs('RQ-GUARD', ['failed', 'failed', 'failed', 'merged', 'empty']);
    expect(rankTemplates(feed(rows)).templates[0]).toMatchObject({
      completed: 5, merged: 1, empty: 1, incomplete: 0, failed: 3, mergeRate: 0.2,
    });
    const out: string[] = [];
    const io = {
      out: (line: string) => { out.push(line); }, err: (line: string) => { throw new Error(line); },
      stdin: { async *[Symbol.asyncIterator]() { yield JSON.stringify(feed(rows)); } },
    };
    expect(await cmdMetrics(['templates', '--stdin'], io)).toBe(0);
    expect(out.join('\n')).toContain('RQ-GUARD-*  1/5 merged, 1 empty, 0 incomplete, 3 failed, 0 pending');
  });

  it('sends human-mode refusals to stderr and keeps stdout empty', async () => {
    for (const [argv, input] of [
      [['templates', '--bogus'], ''],
      [['templates', '--stdin'], 'PRIVATE INVALID JSON'],
    ] as const) {
      const out: string[] = [], err: string[] = [];
      const io = {
        out: (line: string) => { out.push(line); }, err: (line: string) => { err.push(line); },
        stdin: { async *[Symbol.asyncIterator]() { yield input; } },
      };
      expect(await cmdMetrics([...argv], io)).toBe(2);
      expect(out).toEqual([]);
      expect(err).toHaveLength(1);
      expect(err[0]).not.toContain('PRIVATE');
    }
  });
});
