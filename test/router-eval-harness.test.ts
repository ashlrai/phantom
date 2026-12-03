/**
 * RQ-SELFOPT-EVAL-HARNESS: the offline router-eval regression benchmark.
 *
 * Reruns the `logged` policy over the frozen router day in
 * benchmarks/router-eval/jobs.jsonl and requires the committed baseline.json
 * to reproduce exactly — this suite is what carries the harness into the
 * daily master run. Challenger policies pin the counterfactual/unobserved
 * honesty rules; malformed-input and CLI tests guard the seams.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import {
  BUILTIN_ROUTER_POLICIES,
  builtinRouterPolicy,
  evaluateRouterPolicy,
  formatRouterEvalMarkdown,
  parseRouterEvalDataset,
  parseRouterWeightTable,
  weightsRouterPolicy,
  wilsonInterval,
  type PolicyJobView,
  type RouterEvalReport,
  type RouterPolicy,
} from '../src/core/eval/router-eval.js';
import { cmdEvalRouter } from '../src/cli/eval-router.js';

const DIR = fileURLToPath(new URL('../benchmarks/router-eval/', import.meta.url));
const JOBS = readFileSync(`${DIR}jobs.jsonl`, 'utf8');
const BASELINE = JSON.parse(readFileSync(`${DIR}baseline.json`, 'utf8')) as RouterEvalReport;

function evaluate(policy: string) {
  const ds = parseRouterEvalDataset(JOBS);
  return evaluateRouterPolicy(ds, builtinRouterPolicy(policy, ds.jobs)!);
}

describe('frozen router-eval dataset', () => {
  it.each(['null', '[]', '42', '"text"', 'true'])('rejects non-object JSON %s with its source location', (value) => {
    expect(() => parseRouterEvalDataset(`# comment\n${value}`, 'fixture.jsonl')).toThrow('fixture.jsonl:2: line must be an object');
  });

  it('parses the committed day: 1 meta line, 45 validated job lines', () => {
    const ds = parseRouterEvalDataset(JOBS);
    expect(ds.jobs).toHaveLength(45);
    expect(ds.meta.id).toBe('router-eval-2026-10-26');
    expect(Object.keys(ds.meta.arms ?? {})).toHaveLength(6);
    expect(ds.jobs.filter((j) => j.outcome === 'held')).toHaveLength(2);
    expect(ds.jobs.filter((j) => j.outcome === 'pending')).toHaveLength(1);
    expect(ds.jobs.filter((j) => j.arms !== undefined)).toHaveLength(13);
  });

  it.each([
    ['duplicate job id', (l: object) => `${JSON.stringify(l)}\n${JSON.stringify(l)}`],
    ['unknown outcome', (l: object) => JSON.stringify({ ...l, outcome: 'shipped' })],
    ['held with a chosen arm', (l: object) => JSON.stringify({ ...l, outcome: 'held' })],
    ['chosen outside candidates', (l: object) => JSON.stringify({ ...l, chosen: 'elsewhere' })],
    ['arm entry outside candidates', (l: object) => JSON.stringify({ ...l, arms: { elsewhere: { outcome: 'merged' } } })],
    ['counterfactual contradicting the record', (l: object) => JSON.stringify({ ...l, arms: { 'local-qwen': { outcome: 'merged' }, 'codex-cmp': { outcome: 'closed' } } })],
    ['non-terminal counterfactual', (l: object) => JSON.stringify({ ...l, arms: { 'local-qwen': { outcome: 'held' }, 'codex-cmp': { outcome: 'merged' } } })],
    ['negative cost', (l: object) => JSON.stringify({ ...l, costUsd: -1 })],
    ['fractional tokens', (l: object) => JSON.stringify({ ...l, tokens: 1.5 })],
    ['duplicate meta line', (l: object) => `{"v":1,"kind":"meta","id":"a"}\n{"v":1,"kind":"meta","id":"b"}\n${JSON.stringify(l)}`],
    ['meta after jobs', (l: object) => `${JSON.stringify(l)}\n{"v":1,"kind":"meta","id":"late"}`],
    ['unsupported version', (l: object) => JSON.stringify({ ...l, v: 2 })],
  ])('rejects %s', (_name, mutate) => {
    const line = { v: 1, id: 'J1', pool: 'local-qwen', candidates: ['local-qwen', 'codex-cmp'], chosen: 'local-qwen', outcome: 'closed', costUsd: 0 };
    expect(() => parseRouterEvalDataset(mutate(line))).toThrowError(/jobs\.jsonl:\d+:/);
  });

  it('rejects a counterfactual metric that disagrees with the record', () => {
    const line = { v: 1, id: 'J1', candidates: ['a', 'b'], chosen: 'a', outcome: 'merged', costUsd: 2, arms: { a: { outcome: 'merged', costUsd: 3 } } };
    expect(() => parseRouterEvalDataset(JSON.stringify(line))).toThrow('contradicts');
  });

  it('accepts an optional work_class and rejects a non-string one', () => {
    const base = { v: 1, id: 'J1', candidates: ['a', 'b'], chosen: 'a', outcome: 'merged' };
    const ds = parseRouterEvalDataset(JSON.stringify({ ...base, work_class: 'repair' }));
    expect(ds.jobs[0]!.work_class).toBe('repair');
    expect(() => parseRouterEvalDataset(JSON.stringify({ ...base, work_class: 7 }))).toThrow('bad work_class');
    expect(parseRouterEvalDataset(JSON.stringify(base)).jobs[0]!.work_class).toBeUndefined();
  });
});

describe('logged policy — the committed baseline', () => {
  it('reproduces benchmarks/router-eval/baseline.json exactly', () => {
    const ds = parseRouterEvalDataset(JOBS);
    const report = evaluateRouterPolicy(ds, builtinRouterPolicy('logged', ds.jobs)!, { includeDecisions: true });
    expect(report).toEqual(BASELINE);
  });

  it('reports the headline metrics with intervals over the resolved cohort', () => {
    const report = evaluate('logged');
    expect(report.coverage).toEqual({ jobs: 45, changed: 0, rejected: 0, observed: 42, unobserved: 0, held: 2, pending: 1, resolved: 42 });
    expect(report.mergeRate).toEqual({ value: 29 / 42, ci95: wilsonInterval(29, 42), n: 42 });
    expect(report.mergeRate.ci95![0]).toBeLessThan(report.mergeRate.value!);
    expect(report.mergeRate.ci95![1]).toBeGreaterThan(report.mergeRate.value!);
    expect(report.costPerMergedPrUsd.value).toBeCloseTo(2.55, 2);
    expect(report.wallTimeMsMean.value).toBeCloseTo(3_060_000, -5);
    expect(report.perArm.map((a) => a.arm)).toEqual(['codex-cmp', 'codex-personal', 'devin', 'local-qwen', 'prompt:adaptive']);
  });

  it('is deterministic across replays (seeded bootstrap, no clock)', () => {
    expect(evaluate('logged')).toEqual(evaluate('logged'));
    expect(formatRouterEvalMarkdown(evaluate('logged'))).toContain('Merge rate | 69.0%');
  });
});

describe('challenger policies', () => {
  it('strict-pool overrides the router: counterfactual where frozen, unobserved elsewhere', () => {
    const report = evaluate('strict-pool');
    expect(report.coverage).toEqual({ jobs: 45, changed: 7, rejected: 0, observed: 38, unobserved: 6, held: 0, pending: 1, resolved: 38 });
    const ds = parseRouterEvalDataset(JOBS);
    const withDecisions = evaluateRouterPolicy(ds, builtinRouterPolicy('strict-pool', ds.jobs)!, { includeDecisions: true });
    expect(withDecisions.decisions!.filter((d) => d.resolution === 'counterfactual').map((d) => d.id)).toEqual(['RQ-006']);
    expect(withDecisions.decisions!.filter((d) => d.resolution === 'unobserved').map((d) => d.id))
      .toEqual(['RQ-015', 'RQ-023', 'RQ-041', 'RQ-042', 'RQ-043', 'RQ-044']);
  });

  it('cheapest pays less per merged PR on the frozen counterfactual surface', () => {
    const report = evaluate('cheapest');
    expect(report.coverage).toEqual({ jobs: 45, changed: 24, rejected: 0, observed: 30, unobserved: 15, held: 0, pending: 0, resolved: 30 });
    // Prompt arms are replayable too: both bake-offs land on prompt:plain.
    const ds = parseRouterEvalDataset(JOBS);
    const withDecisions = evaluateRouterPolicy(ds, builtinRouterPolicy('cheapest', ds.jobs)!, { includeDecisions: true });
    const prompts = withDecisions.decisions!.filter((d) => d.id === 'RQ-041' || d.id === 'RQ-042');
    expect(prompts.map((d) => d.replayed)).toEqual(['prompt:plain', 'prompt:plain']);
    expect(report.costPerMergedPrUsd.value!).toBeLessThan(BASELINE.costPerMergedPrUsd.value!);
    expect(report.costPerMergedPrUsd.value!).toBeCloseTo(2.139, 3);
  });

  it('hold-all observes nothing and reports nulls, never fabricated zeros', () => {
    const report = evaluate('hold-all');
    expect(report.coverage.observed).toBe(0);
    expect(report.mergeRate.value).toBeNull();
    expect(report.costPerMergedPrUsd.value).toBeNull();
    expect(report.wallTimeMsMean.value).toBeNull();
  });

  it('rejects a policy decision outside the recorded candidates', () => {
    const rogue: RouterPolicy = { name: 'rogue', decide: () => ({ arm: 'not-a-candidate' }) };
    const report = evaluateRouterPolicy(parseRouterEvalDataset(JOBS), rogue);
    expect(report.coverage.rejected).toBe(45);
    expect(report.coverage.observed).toBe(0);
  });

  it('runs an arbitrary caller policy through the same seam', () => {
    const onlyLocal: RouterPolicy = {
      name: 'only-local',
      decide: (job, catalog) => {
        const local = job.candidates.find((arm) => catalog[arm]?.tier === 'local');
        return local ? { arm: local } : { arm: null, reason: 'no local seat' };
      },
    };
    const ds = parseRouterEvalDataset(JOBS);
    const report = evaluateRouterPolicy(ds, onlyLocal, { includeDecisions: true });
    expect(report.decisions!.filter((d) => d.replayed === 'local-qwen'))
      .toHaveLength(ds.jobs.filter((j) => j.candidates.includes('local-qwen')).length);
    expect(report.coverage.rejected).toBe(0);
    expect(report.decisions!.filter((d) => d.reason === 'no local seat').length).toBeGreaterThan(0);
  });
});

describe('parseRouterWeightTable', () => {
  it('reads a router.weight-proposals.v1 report proposals array', () => {
    const table = parseRouterWeightTable(JSON.stringify({
      schema: 'router.weight-proposals.v1',
      proposals: [
        { work_class: 'repair', lane: 'alpha', status: 'proposed', proposed_weight: 0.62 },
        { work_class: 'repair', lane: 'beta', status: 'refused', reason: 'insufficient-evidence', proposed_weight: 0.5 },
      ],
    }));
    expect(table.get('["repair","alpha"]')).toBe(0.62);
    expect(table.get('["repair","beta"]')).toBe(0.5);
    expect(table.size).toBe(2);
  });

  it('reads a plain weights object and a bare array', () => {
    const obj = parseRouterWeightTable(JSON.stringify({ weights: [{ work_class: 'docs', lane: 'gamma', weight: 0.7 }] }));
    expect(obj.get('["docs","gamma"]')).toBe(0.7);
    const bare = parseRouterWeightTable(JSON.stringify([{ work_class: 'docs', lane: 'delta', weight: 0.4 }]));
    expect(bare.get('["docs","delta"]')).toBe(0.4);
  });

  it.each([
    ['not JSON', '{oops'],
    ['a scalar', '42'],
    ['an empty object', '{}'],
    ['a non-array weights', '{"weights": {}}'],
    ['a missing weight', '{"weights": [{"work_class": "docs", "lane": "gamma"}]}'],
    ['an out-of-range weight', '{"weights": [{"work_class": "docs", "lane": "gamma", "weight": 1.5}]}'],
    ['a non-route-id lane', '{"weights": [{"work_class": "docs", "lane": "not a lane!", "weight": 0.5}]}'],
    ['the unknown placeholder', '{"weights": [{"work_class": "unknown", "lane": "gamma", "weight": 0.5}]}'],
    ['a duplicate pair', '{"weights": [{"work_class": "docs", "lane": "gamma", "weight": 0.5}, {"work_class": "docs", "lane": "gamma", "weight": 0.6}]}'],
    ['a malformed proposal row', '{"proposals": [{"work_class": "docs"}]}'],
  ])('rejects %s', (_name, text) => {
    expect(() => parseRouterWeightTable(text)).toThrow(/weight table/);
  });
});

describe('weights policy', () => {
  const table = parseRouterWeightTable(JSON.stringify({ weights: [
    { work_class: 'repair', lane: 'beta', weight: 0.7 },
    { work_class: 'repair', lane: 'alpha', weight: 0.4 },
    { work_class: 'docs', lane: 'alpha', weight: 0.6 },
    { work_class: 'docs', lane: 'beta', weight: 0.6 },
  ] }));
  const policy = weightsRouterPolicy(table);
  const job = (over: Partial<PolicyJobView>): PolicyJobView => ({
    id: 'J', candidates: ['alpha', 'beta'], ...over,
  });

  it('routes to the highest learned weight for the job work_class', () => {
    const d = policy.decide(job({ work_class: 'repair', pool: 'alpha' }), {});
    expect(d.arm).toBe('beta');
    expect(d.reason).toContain('0.7');
  });

  it('keeps the pool hint when weights tie', () => {
    const d = policy.decide(job({ work_class: 'docs', pool: 'alpha' }), {});
    expect(d.arm).toBe('alpha');
    expect(d.reason).toContain('tied');
  });

  it('falls back to recorded candidate order when a tie excludes the pool', () => {
    // docs ties alpha/beta at 0.6; pool 'elsewhere' is not a candidate, so
    // the first recorded candidate wins the tie.
    const d = policy.decide(job({ work_class: 'docs', pool: 'elsewhere' }), {});
    expect(d.arm).toBe('alpha');
    expect(d.reason).toContain('tied');
  });

  it('scores every candidate neutral without a work_class', () => {
    const d = policy.decide(job({ pool: 'alpha' }), {});
    expect(d.arm).toBe('alpha');
    expect(d.reason).toContain('no work_class');
  });

  it('scores unlisted pairs neutral — an empty class still ties to the pool', () => {
    const d = policy.decide(job({ work_class: 'unlisted', pool: 'alpha' }), {});
    expect(d.arm).toBe('alpha');
    expect(d.reason).toContain('tied');
  });

  it('holds when no candidates are recorded', () => {
    expect(policy.decide(job({ work_class: 'repair', candidates: [] }), {}).arm).toBeNull();
  });

  it('replays over a dataset: changed decisions stay honest', () => {
    const ds = parseRouterEvalDataset([
      JSON.stringify({ v: 1, kind: 'meta', id: 'w' }),
      JSON.stringify({ v: 1, id: 'J1', work_class: 'repair', pool: 'alpha', candidates: ['alpha', 'beta'], chosen: 'alpha', outcome: 'merged', arms: { beta: { outcome: 'merged' } } }),
      JSON.stringify({ v: 1, id: 'J2', pool: 'alpha', candidates: ['alpha', 'beta'], chosen: 'beta', outcome: 'merged' }),
    ].join('\n'));
    const report = evaluateRouterPolicy(ds, policy, { includeDecisions: true });
    expect(report.policy).toBe('weights');
    const byId = new Map(report.decisions!.map((d) => [d.id, d]));
    // J1: weights prefer beta; frozen arms cover it -> counterfactual.
    expect(byId.get('J1')).toMatchObject({ replayed: 'beta', changed: true, resolution: 'counterfactual' });
    // J2: no work_class -> neutral -> pool 'alpha' differs from chosen 'beta', unobserved.
    expect(byId.get('J2')).toMatchObject({ replayed: 'alpha', changed: true, resolution: 'unobserved' });
  });
});

describe('confidence intervals', () => {
  it('Wilson bounds degenerate cohorts and stay inside [0, 1]', () => {
    expect(wilsonInterval(0, 0)).toBeNull();
    const [lo, hi] = wilsonInterval(0, 10)!;
    expect(lo).toBe(0);
    expect(hi).toBeGreaterThan(0);
    expect(hi).toBeLessThanOrEqual(1);
    expect(wilsonInterval(42, 42)![1]).toBeCloseTo(1, 12);
  });

  it('bootstrap CIs bracket the point estimate and honor a degenerate ratio', () => {
    const report = evaluate('logged');
    for (const key of ['costPerMergedPrUsd', 'tokensPerMergedPr', 'wallTimeMsMean'] as const) {
      const m = report[key];
      expect(m.ci95![0]).toBeLessThanOrEqual(m.value!);
      expect(m.ci95![1]).toBeGreaterThanOrEqual(m.value!);
      expect(m.n).toBeGreaterThan(0);
    }
    // A cohort of one cannot support a bootstrap interval.
    const single = parseRouterEvalDataset(JSON.stringify({ v: 1, id: 'J1', candidates: ['a'], chosen: 'a', outcome: 'merged', costUsd: 1, wallTimeMs: 1000 }));
    const r = evaluateRouterPolicy(single, builtinRouterPolicy('logged', single.jobs)!);
    expect(r.wallTimeMsMean.ci95).toBeNull();
    expect(r.costPerMergedPrUsd.ci95).toBeNull();
  });
});

describe('phm eval router CLI', () => {
  function harness() {
    const writes = new Map<string, string>();
    const outs: string[] = [];
    const errs: string[] = [];
    const deps = {
      readFile: (path: string) => readFileSync(path, 'utf8'),
      writeFile: (path: string, text: string) => { writes.set(path, text); },
      out: (t: string) => outs.push(t),
      err: (t: string) => errs.push(t),
    };
    return { writes, outs, errs, deps };
  }

  it('--check reproduces the committed baseline (the daily gate)', async () => {
    const h = harness();
    expect(await cmdEvalRouter(['--dataset', `${DIR}jobs.jsonl`, '--decisions', '--check', `${DIR}baseline.json`], h.deps)).toBe(0);
    expect(h.outs[0]).toContain("policy 'logged' reproduces the baseline");
    expect(h.errs).toEqual([]);
  });

  it('--check exits 1 and names the drift on a tampered baseline', async () => {
    const h = harness();
    const tampered = { ...BASELINE, mergeRate: { ...BASELINE.mergeRate, value: 0.5 } };
    const readFile = (path: string) => path.endsWith('baseline.json') ? JSON.stringify(tampered) : readFileSync(path, 'utf8');
    expect(await cmdEvalRouter(['--dataset', `${DIR}jobs.jsonl`, '--check', 'baseline.json'], { ...h.deps, readFile })).toBe(1);
    expect(h.errs[0]).toContain('router-eval regression');
    expect(h.errs[0]).toContain('mergeRate');
    const h2 = harness();
    const readGarbage = (path: string) => path.endsWith('baseline.json') ? '{"not":"a report"}' : readFileSync(path, 'utf8');
    expect(await cmdEvalRouter(['--dataset', `${DIR}jobs.jsonl`, '--check', 'baseline.json'], { ...h2.deps, readFile: readGarbage })).toBe(1);
    expect(h2.errs[0]).toContain('router-eval regression');
  });

  it('prints markdown by default, JSON with --json, and honors --write', async () => {
    const h = harness();
    expect(await cmdEvalRouter(['--dataset', `${DIR}jobs.jsonl`, '--write', 'out.json'], h.deps)).toBe(0);
    expect(h.outs[0]).toContain('# Router eval report');
    expect(JSON.parse(h.writes.get('out.json')!).policy).toBe('logged');
    const h2 = harness();
    expect(await cmdEvalRouter(['--dataset', `${DIR}jobs.jsonl`, '--policy', 'cheapest', '--json'], h2.deps)).toBe(0);
    expect(JSON.parse(h2.outs[0]).policy).toBe('cheapest');
  });

  it('replays the weights policy from a --weights file end to end', async () => {
    const h = harness();
    const dataset = [
      JSON.stringify({ v: 1, kind: 'meta', id: 'w' }),
      JSON.stringify({ v: 1, id: 'J1', work_class: 'repair', pool: 'alpha', candidates: ['alpha', 'beta'], chosen: 'alpha', outcome: 'merged', arms: { beta: { outcome: 'merged' } } }),
      JSON.stringify({ v: 1, id: 'J2', pool: 'alpha', candidates: ['alpha', 'beta'], chosen: 'beta', outcome: 'merged' }),
    ].join('\n');
    const weights = JSON.stringify({ weights: [{ work_class: 'repair', lane: 'beta', weight: 0.9 }] });
    const readFile = (path: string) => path === 'ds.jsonl' ? dataset : path === 'w.json' ? weights : readFileSync(path, 'utf8');
    const code = await cmdEvalRouter(['--dataset', 'ds.jsonl', '--policy', 'weights', '--weights', 'w.json', '--decisions', '--json'], { ...h.deps, readFile });
    expect(code).toBe(0);
    const report = JSON.parse(h.outs[0]) as RouterEvalReport;
    expect(report.policy).toBe('weights');
    const byId = new Map(report.decisions!.map((d) => [d.id, d]));
    expect(byId.get('J1')).toMatchObject({ replayed: 'beta', resolution: 'counterfactual' });
    expect(byId.get('J2')).toMatchObject({ replayed: 'alpha', resolution: 'unobserved' });
  });

  it('validates --weights usage and file readability', async () => {
    const h = harness();
    // --weights without --policy weights is a usage error.
    expect(await cmdEvalRouter(['--dataset', `${DIR}jobs.jsonl`, '--weights', 'w.json'], h.deps)).toBe(2);
    expect(h.errs.at(-1)).toContain('--weights requires --policy weights');
    // --policy weights without --weights is a usage error.
    expect(await cmdEvalRouter(['--dataset', `${DIR}jobs.jsonl`, '--policy', 'weights'], h.deps)).toBe(2);
    expect(h.errs.at(-1)).toContain('--policy weights requires --weights');
    // An unreadable weights file fails closed without echoing it.
    const readFile = (path: string) => { if (path === 'w.json') throw new Error('nope'); return readFileSync(path, 'utf8'); };
    expect(await cmdEvalRouter(['--dataset', `${DIR}jobs.jsonl`, '--policy', 'weights', '--weights', 'w.json'], { ...h.deps, readFile })).toBe(1);
    expect(h.errs.at(-1)).toContain('could not read or parse the weights file');
    // Malformed weights content fails the same way.
    const badRead = (path: string) => path === 'w.json' ? '{not json' : readFileSync(path, 'utf8');
    expect(await cmdEvalRouter(['--dataset', `${DIR}jobs.jsonl`, '--policy', 'weights', '--weights', 'w.json'], { ...h.deps, readFile: badRead })).toBe(1);
    expect(h.errs.at(-1)).toContain('could not read or parse the weights file');
  });

  it('lists policies, rejects unknown ones and validates usage', async () => {
    const h = harness();
    expect(await cmdEvalRouter(['--policy', 'list'], h.deps)).toBe(0);
    expect(h.outs[0]).toBe(BUILTIN_ROUTER_POLICIES.join('\n'));
    expect(await cmdEvalRouter([], h.deps)).toBe(2);
    expect(await cmdEvalRouter(['--dataset', `${DIR}jobs.jsonl`, '--policy', 'nope'], h.deps)).toBe(2);
    expect(await cmdEvalRouter(['--dataset'], h.deps)).toBe(2);
    expect(await cmdEvalRouter(['--dataset', `${DIR}jobs.jsonl`, '--dataset', 'x'], h.deps)).toBe(2);
    expect(await cmdEvalRouter(['--help'], h.deps)).toBe(0);
    expect(await cmdEvalRouter(['--dataset', `${DIR}jobs.jsonl`, '--bogus'], h.deps)).toBe(2);
  });

  it('fails closed on an unreadable dataset and a missing baseline', async () => {
    const h = harness();
    const readFile = () => { throw new Error('nope'); };
    expect(await cmdEvalRouter(['--dataset', 'x.jsonl'], { ...h.deps, readFile })).toBe(1);
    expect(h.errs[0]).toContain('could not read or parse');
    const h2 = harness();
    const readDatasetOnly = (path: string) => { if (path === 'missing.json') throw new Error('nope'); return readFileSync(path, 'utf8'); };
    expect(await cmdEvalRouter(['--dataset', `${DIR}jobs.jsonl`, '--check', 'missing.json'], { ...h2.deps, readFile: readDatasetOnly })).toBe(1);
    expect(h2.errs[0]).toContain('could not read the baseline');
  });
});
