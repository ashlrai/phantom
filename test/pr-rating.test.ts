/** Inert fixtures only. No provider calls, credentials or real fleet state. */
import { describe, expect, it } from 'vitest';
import { rateMergedPrs, type PrRatingGh, type RateMergedPrsOptions } from '../src/core/metrics/pr-rating.js';
import { localModelRater, type Rater, type RatingInput } from '../src/core/metrics/raters.js';
import type { TelemetryEvent, TelemetryInput } from '../src/core/metrics/telemetry.js';
import { cmdMetricsRate, type CmdMetricsRateDeps } from '../src/cli/metrics-rate.js';
import { cmdMetrics } from '../src/cli/metrics.js';

const base = { v: 1 as const, id: 'evt', ts: '2026-10-28T00:00:00.000Z', sessionId: 's', agent: 'devin' };
const pr = { repo: 'ashlrai/phantom', number: 42, deployedToProduction: true };
const merged = (id: string, over: Record<string, unknown> = {}): TelemetryEvent =>
  ({ ...base, id, kind: 'pr.merged', pr, ...over }) as TelemetryEvent;
const rated = (id: string, rater: 'human' | 'llm-judge', num = 42): TelemetryEvent =>
  ({ ...base, id, kind: 'pr.rated', sessionId: 'grader', agent: 'judge', pr: { repo: 'ashlrai/phantom', number: num }, rater, rating: 4 }) as TelemetryEvent;

const judge: Rater = { id: 'test-judge', rate: async () => ({ rating: 4, rubric: 'test rubric' }) };
const ghOk = (title = 'Ship the thing', body = 'Does the thing.'): PrRatingGh =>
  async () => JSON.stringify({ title, body });
const ghFail: PrRatingGh = async () => null;

function harness(events: TelemetryEvent[], over: Partial<RateMergedPrsOptions> = {}) {
  const written: TelemetryInput[] = [];
  const calls: string[][] = [];
  const gh: PrRatingGh = over.gh ?? (async (args) => { calls.push(args); return JSON.stringify({ title: 'Ship the thing', body: 'Does the thing.' }); });
  const record = over.record ?? ((input: TelemetryInput) => { written.push(input); return { ...input, v: 1, id: 'x', ts: base.ts } as TelemetryEvent; });
  return {
    written, calls,
    run: (opts: Partial<RateMergedPrsOptions> = {}) => rateMergedPrs({
      events, gh, rater: judge, record, ...over, ...opts,
    }),
  };
}

describe('rateMergedPrs', () => {
  it('records a pr.rated row for each unjudged merged PR', async () => {
    const h = harness([merged('m1'), merged('m2', { pr: { repo: 'ashlrai/phantom', number: 43 } })]);
    const r = await h.run();
    expect(r.state).toBe('ok');
    expect(r).toMatchObject({ merged: 2, alreadyRated: 0, sampled: 2, fetched: 2, fetchFailed: 0, rated: 2, dropped: 0 });
    expect(h.written).toHaveLength(2);
    const first = h.written[0]!;
    expect(first.kind).toBe('pr.rated');
    if (first.kind !== 'pr.rated') return;
    expect(first.rater).toBe('llm-judge');
    expect(first.rating).toBe(4);
    expect(first.rubric).toBe('test rubric');
    expect(first.agent).toBe('test-judge');
    expect(first.sessionId).toBe('pr-rating:ashlrai/phantom#42');
    expect(first.pr).toEqual(pr);
    expect(h.calls[0]).toEqual(['pr', 'view', '42', '--repo', 'ashlrai/phantom', '--json', 'title,body']);
  });

  it('skips PRs already llm-judge rated but not human-rated ones', async () => {
    const h = harness([
      merged('m1'), rated('r1', 'llm-judge'),
      merged('m2', { pr: { repo: 'ashlrai/phantom', number: 43 } }), rated('r2', 'human', 43),
      merged('m3', { pr: { repo: 'ashlrai/phantom', number: 44 } }),
    ]);
    const r = await h.run();
    expect(r.merged).toBe(3);
    expect(r.alreadyRated).toBe(1);
    expect(r.rated).toBe(2);
    expect(h.written.map((w) => w.kind === 'pr.rated' && w.pr.number)).toEqual([43, 44]);
  });

  it('dedups repeated pr.merged rows for the same PR', async () => {
    const h = harness([merged('m1'), merged('m1b', { sessionId: 'other' }), merged('m2', { pr: { repo: 'ASHLRAI/Phantom', number: 42 } })]);
    const r = await h.run();
    expect(r.merged).toBe(1);
    expect(r.rated).toBe(1);
    expect(h.calls).toHaveLength(1);
  });

  it('ignores non-merge kinds and malformed PR refs', async () => {
    const h = harness([
      { ...base, id: 'o', kind: 'pr.opened', pr } as TelemetryEvent,
      { ...base, id: 'v', kind: 'pr.reverted', pr } as TelemetryEvent,
      { ...base, id: 'u', kind: 'usage', inputTokens: 1, outputTokens: 1 } as TelemetryEvent,
      merged('bad', { pr: { repo: 'not a repo', number: 1 } }),
      merged('m1'),
    ]);
    const r = await h.run();
    expect(r.merged).toBe(1);
    expect(r.rated).toBe(1);
  });

  it('counts gh failures and missing titles without rating them', async () => {
    const h = harness([merged('m1'), merged('m2', { pr: { repo: 'ashlrai/phantom', number: 43 } })], {
      gh: async (args) => args.includes('43') ? null : JSON.stringify({ body: 'no title' }),
    });
    const r = await h.run();
    expect(r).toMatchObject({ sampled: 2, fetched: 0, fetchFailed: 2, rated: 0 });
    expect(h.written).toHaveLength(0);
  });

  it('drops rater failures and record refusals without sinking the run', async () => {
    const flaky: Rater = {
      id: 'flaky',
      rate: async ({ pr: p }: RatingInput) => {
        if (p.number === 42) throw new Error('grader down');
        return { rating: 5, rubric: 'x'.repeat(600) }; // over the contract's 500-char rubric bound
      },
    };
    // The real recordEvent refuses rubric text past 500 chars; mirror that refusal here.
    const contractRecord = (input: TelemetryInput): TelemetryEvent => {
      if (input.kind === 'pr.rated' && typeof input.rubric === 'string' && input.rubric.length > 500) {
        throw new Error('Invalid telemetry event.');
      }
      return { ...input, v: 1, id: 'x', ts: base.ts } as TelemetryEvent;
    };
    const h = harness([merged('m1'), merged('m2', { pr: { repo: 'ashlrai/phantom', number: 43 } })], { rater: flaky, record: contractRecord });
    const r = await h.run();
    expect(r).toMatchObject({ fetched: 2, rated: 0, dropped: 2 });
  });

  it('honours the deterministic sample gate and the fetch limit', async () => {
    const events = Array.from({ length: 8 }, (_, i) =>
      merged(`m${i}`, { pr: { repo: 'ashlrai/phantom', number: 100 + i } }));
    const h = harness(events);
    const none = await h.run({ rate: 0 });
    expect(none).toMatchObject({ sampled: 0, fetched: 0, rated: 0 });
    const all = await h.run({ rate: 1, limit: 3 });
    expect(all).toMatchObject({ sampled: 3, fetched: 3, rated: 3 });
    expect(h.calls).toHaveLength(3);
    const sampled = await h.run({ rate: 0.5 });
    expect(sampled.sampled).toBeGreaterThanOrEqual(0);
    expect(sampled.sampled).toBeLessThanOrEqual(8);
  });

  it('returns journal-unreadable when the journal read throws', async () => {
    const r = await rateMergedPrs({
      readEvents: () => { throw new Error('too large'); },
      gh: ghFail, rater: judge,
      record: () => { throw new Error('must not write'); },
    });
    expect(r.state).toBe('journal-unreadable');
    expect(r.rated).toBe(0);
  });

  it('uses localModelRater prompt parsing through an injected complete', async () => {
    const prompts: string[] = [];
    const rater = localModelRater(async (prompt) => { prompts.push(prompt); return 'Rating: 5'; });
    const h = harness([merged('m1')], { rater });
    const r = await h.run();
    expect(r.rated).toBe(1);
    expect(prompts[0]).toContain('Title: Ship the thing');
    expect(prompts[0]).toContain('Does the thing.');
    expect(h.written[0]!.kind === 'pr.rated' && h.written[0]!.rating).toBe(5);
  });

  it('rejects invalid options like gradeBatch does', async () => {
    const h = harness([merged('m1')]);
    await expect(h.run({ rate: 2 })).rejects.toThrow(/Sample rate/);
    await expect(h.run({ limit: 0 })).rejects.toThrow(/Limit/);
    await expect(h.run({ concurrency: 0 })).rejects.toThrow(/Concurrency/);
    await expect(rateMergedPrs({ rater: judge } as unknown as RateMergedPrsOptions)).rejects.toThrow(/gh reader/);
    await expect(rateMergedPrs({ gh: ghFail } as unknown as RateMergedPrsOptions)).rejects.toThrow(/rater/);
  });
});

describe('phm metrics rate', () => {
  const deps = (over: Partial<CmdMetricsRateDeps> = {}): CmdMetricsRateDeps => ({
    out: (l: string) => { lines.push(l); }, err: (l: string) => { errs.push(l); },
    gh: ghOk(), rater: judge, events: [merged('m1')],
    record: (input: TelemetryInput) => ({ ...input, v: 1, id: 'x', ts: base.ts }) as TelemetryEvent,
    ...over,
  });
  let lines: string[], errs: string[];
  const reset = () => { lines = []; errs = []; };

  it('prints the result as JSON with --json', async () => {
    reset();
    expect(await cmdMetricsRate(['--json'], deps())).toBe(0);
    const result = JSON.parse(lines[0]!) as { rated: number; state: string };
    expect(result.state).toBe('ok');
    expect(result.rated).toBe(1);
  });

  it('prints a text summary without --json', async () => {
    reset();
    expect(await cmdMetricsRate([], deps())).toBe(0);
    expect(lines[0]).toContain('1 pr.rated row(s) recorded');
  });

  it('rejects bad flags and exits 2', async () => {
    reset();
    expect(await cmdMetricsRate(['--rate', '2'], deps())).toBe(2);
    expect(await cmdMetricsRate(['--limit', '0'], deps())).toBe(2);
    expect(await cmdMetricsRate(['--bogus'], deps())).toBe(2);
    expect(errs.length).toBeGreaterThan(0);
  });

  it('exits 1 when the journal is unreadable', async () => {
    reset();
    const d = deps({ events: undefined, readEvents: () => { throw new Error('too large'); } });
    expect(await cmdMetricsRate([], d)).toBe(1);
  });

  it('prints usage on --help and dispatches through cmdMetrics', async () => {
    reset();
    expect(await cmdMetricsRate(['--help'], deps())).toBe(0);
    expect(lines[0]).toContain('Usage: phm metrics rate');
    reset();
    expect(await cmdMetrics(['rate', '--help'], { out: (l) => lines.push(l), err: (l) => errs.push(l) })).toBe(0);
    expect(lines[0]).toContain('Usage: phm metrics rate');
  });
});
