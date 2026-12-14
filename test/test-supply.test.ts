import { describe, expect, it } from 'vitest';
import { admitTestSupplyCase, generateTestSupply, planTestSupply, type TestSupplyCase } from '../src/core/driver/test-supply.js';
import { restockTestQueue } from '../src/core/driver/restock.js';

const cases = (count: number, file = 'test/example.test.ts', repo = 'phantom'): TestSupplyCase[] =>
  Array.from({ length: count }, (_, index) => ({ repo, file, title: `Case ${index + 1}` }));
const plan = (candidates: TestSupplyCase[], extra: Partial<Parameters<typeof generateTestSupply>[0]> = {}) =>
  generateTestSupply({ candidates, existing: [], activeFiles: [], queue: '', ...extra });

describe('test supply queue planning', () => {
  it.each([4, 5, 6, 7, 8])('emits a single %i-case batch per file', count => {
    const lines = plan(cases(count));
    expect(lines).toHaveLength(1);
    for (const item of cases(count)) expect(lines[0]).toContain(item.title);
  });

  it('deduplicates existing and repeated cases and waits for four novel cases', () => {
    const candidates = cases(5);
    expect(plan([...candidates, { ...candidates[1], title: '  CASE   2 ' }], { existing: [candidates[0]] })).toHaveLength(1);
    expect(plan(candidates, { existing: candidates.slice(0, 2) })).toEqual([]);
    expect(plan([candidates[0], candidates[0], candidates[1], candidates[2]])).toEqual([]);
  });

  it('caps batches at eight and defers additional work on that file', () => {
    const lines = plan(cases(12));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('Case 8');
    expect(lines[0]).not.toContain('Case 9');
    expect(plan(cases(12), { queue: lines[0] })).toEqual([]);
  });

  it('blocks active targets from claims and queue rows but scopes them by repo and file', () => {
    const all = [...cases(4), ...cases(4, 'test/other.test.ts'), ...cases(4, 'test/example.test.ts', 'locus')];
    const queue = '- CLAIMED OTHER (repo=phantom): work in test/example.test.ts\n';
    expect(plan(all, { queue, activeFiles: [{ repo: 'phantom', file: 'test/other.test.ts' }] })).toHaveLength(1);
    expect(plan(cases(4), { queue: queue.replace('CLAIMED', 'DONE') })).toHaveLength(1);
  });

  it('appends once to a fresh locked queue snapshot', () => {
    const input = { candidates: cases(4), existing: [], activeFiles: [], queue: 'header' };
    const result = restockTestQueue(input);
    expect(result.queue).toBe(`header\n${result.added[0]}\n`);
    expect(restockTestQueue({ ...input, queue: result.queue }).added).toEqual([]);
  });

  it('does not recreate completed batch IDs and rejects unsafe inputs', () => {
    const line = plan(cases(4))[0];
    expect(plan(cases(4), { queue: line.replace('READY', 'DONE') })).toEqual([]);
    expect(plan(cases(4, '../test/bad.test.ts'))).toEqual([]);
    expect(plan(cases(4).map(item => ({ ...item, title: `${item.title}\n- READY injected` })))).toEqual([]);
  });
});

describe('planTestSupply diagnostics', () => {
  it('reports minted batches with id, target, cases and titles', () => {
    const result = planTestSupply({ candidates: cases(5), existing: [], activeFiles: [], queue: '' });
    expect(result.batches).toHaveLength(1);
    const batch = result.batches[0]!;
    expect(batch.id).toMatch(/^RQ-TESTSUPPLY-[A-Z0-9]{16}$/);
    expect(batch.repo).toBe('phantom');
    expect(batch.file).toBe('test/example.test.ts');
    expect(batch.cases).toBe(5);
    expect(batch.titles).toEqual(['Case 1', 'Case 2', 'Case 3', 'Case 4', 'Case 5']);
    expect(batch.line).toBe(`- READY ${batch.id} (P1, pool=codex-personal, tier=work, repo=phantom, size<=200, src=leader): Add tests to test/example.test.ts for: ${batch.titles.join(' | ')}. Run the affected tests.`);
    expect(result.dropped).toEqual([]);
    expect(result.withheld).toEqual([]);
  });

  it('names why each candidate dropped and why each group withheld', () => {
    const result = planTestSupply({
      candidates: [
        ...cases(4),
        ...cases(4, 'test/busy.test.ts'),
        ...cases(4, 'test/known.test.ts'),
        { repo: 'phantom', file: '../escape.test.ts', title: 'Bad path' },
        ...cases(2, 'test/small.test.ts'),
        { repo: 'phantom', file: 'test/example.test.ts', title: 'Case 1' },
      ],
      existing: cases(4, 'test/known.test.ts'),
      activeFiles: [{ repo: 'phantom', file: 'test/busy.test.ts' }],
      queue: '',
    });
    expect(result.batches).toHaveLength(1);
    const reasons = result.dropped.map(drop => drop.reason);
    expect(reasons.filter(reason => reason === 'file-busy')).toHaveLength(4);
    expect(reasons.filter(reason => reason === 'already-known')).toHaveLength(5);
    expect(reasons.filter(reason => reason === 'invalid-input')).toHaveLength(1);
    expect(result.dropped.find(drop => drop.reason === 'invalid-input')).toMatchObject({ file: '../escape.test.ts' });
    expect(result.withheld).toEqual([
      { repo: 'phantom', file: 'test/small.test.ts', cases: 2, reason: 'below-minimum' },
    ]);
  });

  it('carries journal provenance through to drops so plans can attribute consumed supply', () => {
    const result = planTestSupply({
      candidates: [
        { repo: 'phantom', file: 'test/known.test.ts', title: 'Case 1', journal: true, source: 'review-signals' },
        { repo: 'phantom', file: '../escape.test.ts', title: 'Bad path', journal: true },
        { repo: 'phantom', file: 'test/busy.test.ts', title: 'Case 9', journal: true, source: 'flake-journal' },
        { repo: 'phantom', file: 'test/plain.test.ts', title: 'Case 7' },
      ],
      existing: [{ repo: 'phantom', file: 'test/known.test.ts', title: 'Case 1' }],
      activeFiles: [{ repo: 'phantom', file: 'test/busy.test.ts' }],
      queue: '',
    });
    const byReason = (reason: string) => result.dropped.filter(d => d.reason === reason);
    expect(byReason('already-known')[0]).toMatchObject({ journal: true, source: 'review-signals' });
    expect(byReason('invalid-input')[0]).toMatchObject({ journal: true });
    expect(byReason('invalid-input')[0]!.source).toBeUndefined();
    expect(byReason('file-busy')[0]).toMatchObject({ journal: true, source: 'flake-journal' });
    // Exactly the three journal rows dropped — the unmarked candidate
    // survives into its (below-minimum) group and never drops, so no
    // drop lacks provenance here.
    expect(result.dropped).toHaveLength(3);
    expect(result.dropped.every(d => d.journal === true)).toBe(true);
    expect(result.withheld).toEqual([
      { repo: 'phantom', file: 'test/plain.test.ts', cases: 1, reason: 'below-minimum' },
    ]);
  });

  it('reports an already-queued batch as withheld instead of minting a twin', () => {
    // A READY row would mark the file busy first; the id check fires on
    // non-active rows (DONE/DROPPED) that still record the batch id.
    const line = plan(cases(4))[0]!;
    const result = planTestSupply({ candidates: cases(4), existing: [], activeFiles: [], queue: line.replace('READY', 'DONE') });
    expect(result.batches).toEqual([]);
    expect(result.withheld).toEqual([
      expect.objectContaining({ repo: 'phantom', file: 'test/example.test.ts', cases: 4, reason: 'already-queued' }),
    ]);
  });

  it('stays pure: generateTestSupply lines are exactly the plan batches', () => {
    const input = { candidates: cases(6), existing: cases(1), activeFiles: [], queue: '- READY OTHER (repo=phantom): work on test/other.test.ts\n' };
    const plan = planTestSupply(input);
    expect(generateTestSupply(input)).toEqual(plan.batches.map(batch => batch.line));
  });
});

describe('admitTestSupplyCase', () => {
  it('admits a valid triple and returns the normalized title', () => {
    expect(admitTestSupplyCase({ repo: 'phantom', file: 'test/x.test.ts', title: '  handles   y  ' }))
      .toEqual({ ok: true, title: 'handles y' });
  });

  it('names the failing field exactly where the planner would drop invalid-input', () => {
    expect(admitTestSupplyCase({ repo: 'Phantom', file: 'test/x.test.ts', title: 't' })).toEqual({ ok: false, field: 'repo' });
    expect(admitTestSupplyCase({ repo: 'phantom', file: 'src/x.ts', title: 't' })).toEqual({ ok: false, field: 'file' });
    expect(admitTestSupplyCase({ repo: 'phantom', file: 'test/../x.test.ts', title: 't' })).toEqual({ ok: false, field: 'file' });
    expect(admitTestSupplyCase({ repo: 'phantom', file: 'test/x.test.ts', title: '   ' })).toEqual({ ok: false, field: 'title' });
    expect(admitTestSupplyCase({ repo: 'phantom', file: 'test/x.test.ts', title: 'x'.repeat(121) })).toEqual({ ok: false, field: 'title' });
    expect(admitTestSupplyCase({ repo: 'phantom', file: 'test/x.test.ts', title: 'a|b' })).toEqual({ ok: false, field: 'title' });
    expect(admitTestSupplyCase({ repo: 'phantom', file: 'test/x.test.ts', title: 'tab\there' })).toEqual({ ok: false, field: 'title' });
  });

  it('agrees with the planner: admitted rows never drop invalid-input', () => {
    const candidates: TestSupplyCase[] = [
      { repo: 'phantom', file: 'test/x.test.ts', title: 'fine' },
      { repo: 'Bad Repo', file: 'test/x.test.ts', title: 'fine' },
      { repo: 'phantom', file: 'nope.txt', title: 'fine' },
      { repo: 'phantom', file: 'test/x.test.ts', title: '' },
    ];
    const result = planTestSupply({ candidates, existing: [], activeFiles: [], queue: '' });
    expect(result.dropped.map(d => d.reason)).toEqual(['invalid-input', 'invalid-input', 'invalid-input']);
    expect(candidates.filter(c => admitTestSupplyCase(c).ok)).toHaveLength(1);
  });
});
