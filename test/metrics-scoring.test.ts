import { describe, expect, it } from 'vitest';
import { quality, recommend, rollup, significance } from '../src/core/metrics/scoring.js';
import { gradeBatch, jevRater, localModelRater, sampled, type RatingInput } from '../src/core/metrics/raters.js';
import type { TelemetryEvent } from '../src/core/metrics/telemetry.js';

const base = { v: 1 as const, id: 'event', ts: '2026-10-26T00:00:00.000Z', sessionId: 'session', agent: 'codex' };
const pr = { repo: 'ashlrai/phantom', number: 697, additions: 200, deployedToProduction: true };
const merged = (id: string, production?: boolean): TelemetryEvent => ({ ...base, id, kind: 'pr.merged', pr: { ...pr, deployedToProduction: production } });
const usage: TelemetryEvent = { ...base, id: 'usage', kind: 'usage', inputTokens: 10_000, outputTokens: 0, wallMs: 500, costUsd: 1 };
const item: RatingInput = { pr, title: 'A merged improvement', summary: 'Tests and implementation' };

describe('metrics scoring evidence', () => {
  it('credits only explicit deployment evidence, once per PR', () => {
    const r = rollup([merged('unknown'), merged('unshipped', false), merged('shipped', true), merged('duplicate', true)]);
    expect(r.totals.prsShipped).toBe(1);
    expect(r.prs).toHaveLength(1);
    expect(rollup([merged('unknown')]).totals.value).toBe(0);
    expect(rollup([merged('unshipped', false)]).totals.value).toBe(0);
  });

  it('deduplicates replayed receipts and reconciles session duration independently of event order', () => {
    const ended: TelemetryEvent = { ...base, id: 'ended', kind: 'session.ended', outcome: 'success', wallMs: 1000 };
    const after = rollup([usage, usage, ended, merged('merge', true)]);
    const before = rollup([ended, usage, merged('merge', true)]);
    expect(after.totals.tokens).toBe(10_000);
    expect(after.totals.wallMs).toBe(1000);
    expect(before.totals).toEqual(after.totals);
  });

  it('counts each usage row\'s recorded measure: the split when complete, else totalTokens', () => {
    const totalOnly: TelemetryEvent = { ...base, id: 'usage-total', kind: 'usage', totalTokens: 8_000, wallMs: 500 };
    const both: TelemetryEvent = { ...base, id: 'usage-both', kind: 'usage', inputTokens: 100, outputTokens: 50, totalTokens: 999 };
    const partial: TelemetryEvent = { ...base, id: 'usage-partial', kind: 'usage', totalTokens: 40, inputTokens: 7 };
    const r = rollup([totalOnly, both, partial]);
    // The split row counts 150 and ignores its redundant totalTokens; the
    // partial split beside a total still counts the total — never both.
    expect(r.totals.tokens).toBe(8_190);
    expect(r.byDay[0]!.tokens).toBe(8_190);
  });

  it('applies late ratings and reverts without creating phantom task attempts', () => {
    const rated: TelemetryEvent = { ...base, id: 'rated', sessionId: 'grader', agent: 'judge', kind: 'pr.rated', pr, rater: 'llm-judge', rating: 1 };
    const reverted: TelemetryEvent = { ...base, id: 'reverted', sessionId: 'observer', kind: 'pr.reverted', pr };
    const r = rollup([usage, merged('merge', true), rated]);
    expect(r.totals.sessions).toBe(1);
    expect(r.prs[0]!.quality).toBe(quality(pr, [1]));
    expect(rollup([usage, merged('merge', true), rated, reverted]).totals.value).toBe(0);
    expect(rollup([rated, reverted]).totals.sessions).toBe(0);
  });

  it('preserves task and strategy attribution across a whole session', () => {
    const started: TelemetryEvent = { ...base, id: 'start', kind: 'session.started', taskType: 'bugfix', strategy: 'tdd' };
    const chosen = recommend([started, usage, merged('merge', true)], 'bugfix', ['codex|tdd']);
    expect(chosen.arm).toBe('codex|tdd');
    expect(chosen.reason).toContain('n=1');
    expect(chosen.reason).toContain(`mean=${rollup([started, usage, merged('merge', true)]).totals.valuePerMTok}`);
    expect(recommend([started, usage], 'docs', ['codex']).reason).toContain('no evidence');
    expect(() => recommend([], 'bugfix', [])).toThrow(/at least one/);
  });

  it('totals a retried session\'s wall across its ended events, like tokens and cost', () => {
    // The fleet producer emits one session.ended per finish, so a job
    // retried twice records two ended walls on the same sessionId. Wall
    // accumulates like tokens and cost — the recorded total, not the
    // longest single attempt — so value per hour is not inflated.
    const retried: TelemetryEvent[] = [
      { ...base, id: 'ended-fail', kind: 'session.ended', outcome: 'failure', wallMs: 1_800_000 },
      { ...base, id: 'ended-ok', kind: 'session.ended', outcome: 'success', wallMs: 2_700_000 },
      usage,
      merged('merge', true),
    ];
    const r = rollup(retried);
    expect(r.totals.sessions).toBe(1);
    expect(r.totals.successes).toBe(1);
    expect(r.totals.wallMs).toBe(4_500_000);
    expect(r.totals.valuePerHour).toBeCloseTo(r.totals.value / 1.25, 2);
    // Event order does not change the accumulated wall.
    expect(rollup([...retried].reverse()).totals.wallMs).toBe(4_500_000);
  });

  it('reports efficiency ratios as unmeasured when the group recorded no denominator evidence', () => {
    // A shipped PR with no usage or ended rows: value landed, but tokens and
    // wall time were never recorded — the ratios are unknown, not zero.
    const bare = rollup([{ ...base, id: 'merge-only', kind: 'pr.merged', pr }]);
    expect(bare.totals.prsShipped).toBe(1);
    expect(bare.totals.value).toBeGreaterThan(0);
    expect(bare.totals.tokens).toBe(0);
    expect(bare.totals.valuePerMTok).toBeNull();
    expect(bare.totals.valuePerHour).toBeNull();
    expect(bare.totals.valuePerUsd).toBeNull();
    // A real zero stays zero: recorded tokens against no shipped value.
    const spent = rollup([{ ...base, id: 'spent', kind: 'usage', totalTokens: 5000 }]);
    expect(spent.totals.valuePerMTok).toBe(0);
    // Wall time alone still measures value per hour while tokens stay unknown.
    const timed = rollup([
      { ...base, id: 'ended', kind: 'session.ended', outcome: 'success', wallMs: 3_600_000 },
      { ...base, id: 'merge', kind: 'pr.merged', pr },
    ]);
    expect(timed.totals.valuePerMTok).toBeNull();
    expect(timed.totals.valuePerHour).not.toBeNull();
  });

  it('sorts arms with unmeasured efficiency below measured ones', () => {
    const r = rollup([
      { ...base, id: 'u-merge', sessionId: 'unmeasured', agent: 'quiet', kind: 'pr.merged', pr },
      { ...base, id: 'm-usage', sessionId: 'measured', agent: 'loud', kind: 'usage', inputTokens: 1000, outputTokens: 0 },
      { ...base, id: 'm-merge', sessionId: 'measured', agent: 'loud', kind: 'pr.merged', pr: { ...pr, number: 698 } },
    ]);
    expect(r.byAgent[0]!.key).toBe('loud');
    expect(r.byAgent.at(-1)!.key).toBe('quiet');
    expect(r.byAgent.at(-1)!.valuePerMTok).toBeNull();
  });

  it('explores an arm whose efficiency is unmeasured instead of scoring it as zero reward', () => {
    const loudEvents: TelemetryEvent[] = [];
    for (let i = 0; i < 10; i++) {
      loudEvents.push(
        { ...base, id: `ls${i}`, sessionId: `ls${i}`, agent: 'loud', kind: 'session.started', taskType: 'bugfix' },
        { ...base, id: `lu${i}`, sessionId: `ls${i}`, agent: 'loud', kind: 'usage', inputTokens: 1000, outputTokens: 0 },
        { ...base, id: `lm${i}`, sessionId: `ls${i}`, agent: 'loud', kind: 'pr.merged', pr: { ...pr, number: 700 + i } },
      );
    }
    const events: TelemetryEvent[] = [
      { ...base, id: 'qs', sessionId: 'qs', agent: 'quiet', kind: 'session.started', taskType: 'bugfix' },
      { ...base, id: 'qm', sessionId: 'qs', agent: 'quiet', kind: 'pr.merged', pr },
      ...loudEvents,
    ];
    const chosen = recommend(events, 'bugfix', ['loud', 'quiet']);
    // 'quiet' shipped a PR but recorded no tokens: unmeasured, not zero —
    // its under-sampled exploration bonus can still win, and the reason
    // says the mean is unmeasured rather than quoting a fabricated 0.
    expect(chosen.arm).toBe('quiet');
    expect(chosen.reason).toContain('mean=unmeasured');
    const loudOnly = recommend(events, 'bugfix', ['loud']);
    expect(loudOnly.reason).toContain('mean=');
    expect(loudOnly.reason).not.toContain('unmeasured');
  });

  it('groups efficiency by recorded task type and repo, with unlabeled sessions under unknown', () => {
    // taskType/repo are stamped per session row by the fleet sync; like
    // model/strategy the first recorded label wins for the whole session.
    const r = rollup([
      { ...base, id: 'j-start', sessionId: 'j', kind: 'session.started', taskType: 'judgment', repo: 'ashlrai/phantom' },
      { ...base, id: 'j-usage', sessionId: 'j', kind: 'usage', inputTokens: 10_000, outputTokens: 0 },
      { ...base, id: 'j-merge', sessionId: 'j', kind: 'pr.merged', pr: { ...pr, number: 701 } },
      { ...base, id: 'b-start', sessionId: 'b', kind: 'session.started', taskType: 'bulk', repo: 'ashlrai/phantom-secrets' },
      { ...base, id: 'b-usage', sessionId: 'b', kind: 'usage', inputTokens: 20_000, outputTokens: 0 },
      { ...base, id: 'b-merge', sessionId: 'b', kind: 'pr.merged', pr: { ...pr, repo: 'ashlrai/phantom-secrets', number: 702 } },
      { ...base, id: 'u-usage', sessionId: 'u', kind: 'usage', inputTokens: 5_000, outputTokens: 0 },
      { ...base, id: 'u-merge', sessionId: 'u', kind: 'pr.merged', pr: { ...pr, number: 703 } },
    ]);
    const byType = new Map(r.byTaskType.map((a) => [a.key, a]));
    expect([...byType.keys()].sort()).toEqual(['bulk', 'judgment', 'unknown']);
    expect(byType.get('judgment')!.sessions).toBe(1);
    expect(byType.get('judgment')!.prsShipped).toBe(1);
    expect(byType.get('judgment')!.tokens).toBe(10_000);
    expect(byType.get('bulk')!.tokens).toBe(20_000);
    // The unlabeled session reports its own cell, never guessed onto a class.
    expect(byType.get('unknown')!.sessions).toBe(1);
    expect(byType.get('unknown')!.valuePerMTok).not.toBeNull();
    const byRepo = new Map(r.byRepo.map((a) => [a.key, a]));
    expect([...byRepo.keys()].sort()).toEqual(['ashlrai/phantom', 'ashlrai/phantom-secrets', 'unknown']);
    expect(byRepo.get('ashlrai/phantom')!.prsShipped).toBe(1);
    expect(byRepo.get('ashlrai/phantom-secrets')!.tokens).toBe(20_000);
    // A session with no recorded repo is unknown, and a session with no
    // denominator evidence keeps a null ratio rather than a fabricated zero.
    const bare = rollup([{ ...base, id: 'bare-merge', kind: 'pr.merged', pr: { ...pr, repo: 'ashlrai/phantom', number: 704, deployedToProduction: true } }]);
    expect(bare.byRepo[0]!.key).toBe('unknown');
    expect(bare.byRepo[0]!.valuePerMTok).toBeNull();
    expect(bare.byTaskType[0]!.key).toBe('unknown');
  });

  it('retains the original upside-weighted scoring formula', () => {
    expect(significance({ repo: 'a/b', number: 1 })).toBe(1.3);
    expect(quality(pr)).toBe(0.75);
    expect(quality({ ...pr, ciPassedFirstTry: true, coverageDelta: 2 })).toBe(0.85);
    // coverageDelta stays an accepted optional field but carries no scored
    // term: no coverage evidence source feeds the journal, so the retired
    // +0.1 coverage-gain bonus can never move quality.
    expect(quality({ ...pr, coverageDelta: 50 })).toBe(quality(pr));
  });

  it('scores open→merge minutes per shipped PR and per arm when both stamps are recorded', () => {
    const opened = (id: string, ts: string): TelemetryEvent => ({ ...base, id, kind: 'pr.opened', ts, pr });
    const mergedAt = (id: string, ts: string): TelemetryEvent => ({ ...base, id, kind: 'pr.merged', ts, pr: { ...pr, deployedToProduction: true } });
    const r = rollup([opened('o1', '2026-10-25T23:00:00.000Z'), usage, mergedAt('m1', '2026-10-26T00:00:00.000Z')]);
    expect(r.prs[0]!.openToMergeMinutes).toBe(60);
    expect(r.openToMerge).toEqual({ samples: 1, p50Minutes: 60, p90Minutes: 60 });
    expect(r.byAgent[0]!.openToMergeP50Minutes).toBe(60);
    expect(r.totals.openToMergeP50Minutes).toBe(60);
  });

  it('keeps open→merge unknown without an opened stamp, an ordered pair, or a shipped merge', () => {
    const opened = (id: string, ts: string): TelemetryEvent => ({ ...base, id, kind: 'pr.opened', ts, pr });
    const mergedAt = (id: string, ts: string, number = pr.number): TelemetryEvent => ({ ...base, id, kind: 'pr.merged', ts, pr: { ...pr, number, deployedToProduction: true } });
    // pr.opened alone is a PR observation, never a session attempt.
    const lonely = rollup([opened('o1', '2026-10-25T23:00:00.000Z')]);
    expect(lonely.totals.sessions).toBe(0);
    expect(lonely.openToMerge).toBeNull();
    // Merge without an opened stamp: shipped, but open→merge stays absent.
    const noOpen = rollup([mergedAt('m1', '2026-10-26T00:00:00.000Z')]);
    expect(noOpen.prs[0]).not.toHaveProperty('openToMergeMinutes');
    expect(noOpen.openToMerge).toBeNull();
    // An opened stamp after the merge is inverted evidence — unknown, not negative.
    const inverted = rollup([opened('o1', '2026-10-27T00:00:00.000Z'), mergedAt('m1', '2026-10-26T00:00:00.000Z')]);
    expect(inverted.prs[0]).not.toHaveProperty('openToMergeMinutes');
    expect(inverted.openToMerge).toBeNull();
    // An opened stamp for a PR that never shipped contributes nothing.
    const unopened = rollup([opened('o1', '2026-10-25T23:00:00.000Z'), mergedAt('m1', '2026-10-26T00:00:00.000Z', 999)]);
    expect(unopened.prs[0]).not.toHaveProperty('openToMergeMinutes');
    expect(unopened.openToMerge).toBeNull();
  });

  it('aggregates open→merge across shipped PRs with p50/p90', () => {
    const event = (kind: 'pr.opened' | 'pr.merged', id: string, ts: string, number: number): TelemetryEvent =>
      ({ ...base, id, kind, ts, pr: kind === 'pr.merged' ? { ...pr, number, deployedToProduction: true } : { ...pr, number } });
    const r = rollup([
      event('pr.opened', 'o1', '2026-10-25T23:00:00.000Z', 1), event('pr.merged', 'm1', '2026-10-26T00:00:00.000Z', 1),
      event('pr.opened', 'o2', '2026-10-25T22:00:00.000Z', 2), event('pr.merged', 'm2', '2026-10-26T01:00:00.000Z', 2),
      event('pr.opened', 'o3', '2026-10-25T21:00:00.000Z', 3), event('pr.merged', 'm3', '2026-10-26T03:00:00.000Z', 3),
    ]);
    expect(r.openToMerge).toEqual({ samples: 3, p50Minutes: 180, p90Minutes: 324 });
    expect(r.prs.map((p) => p.openToMergeMinutes)).toEqual([60, 180, 360]);
  });

  it('scores diff size from the recorded split, the ledger total, or a partial split', () => {
    const bare = { repo: 'a/b', number: 1 };
    // The jobs ledger's diff_lines total is the same churn measure the
    // additions+deletions split sums to — fleet merges carry only it.
    expect(significance({ ...bare, diffLines: 999 })).toBeGreaterThan(significance(bare));
    expect(significance({ ...bare, diffLines: 999 })).toBe(significance({ ...bare, additions: 600, deletions: 399 }));
    // The exact split wins when both halves exist; a lone half is a lower
    // bound the recorded total beats.
    expect(significance({ ...bare, additions: 100, deletions: 50, diffLines: 9999 })).toBe(significance({ ...bare, additions: 100, deletions: 50 }));
    expect(significance({ ...bare, additions: 100, diffLines: 150 })).toBe(significance({ ...bare, diffLines: 150 }));
    expect(significance({ ...bare, additions: 100 })).toBe(significance({ ...bare, diffLines: 100 }));
  });

  it('scores open→merge minutes per shipped PR and per arm when both stamps are recorded (2)', () => {
    const opened = (id: string, ts: string): TelemetryEvent => ({ ...base, id, kind: 'pr.opened', ts, pr });
    const mergedAt = (id: string, ts: string): TelemetryEvent => ({ ...base, id, kind: 'pr.merged', ts, pr: { ...pr, deployedToProduction: true } });
    const r = rollup([opened('o1', '2026-10-25T23:00:00.000Z'), usage, mergedAt('m1', '2026-10-26T00:00:00.000Z')]);
    expect(r.prs[0]!.openToMergeMinutes).toBe(60);
    expect(r.openToMerge).toEqual({ samples: 1, p50Minutes: 60, p90Minutes: 60 });
    expect(r.byAgent[0]!.openToMergeP50Minutes).toBe(60);
    expect(r.totals.openToMergeP50Minutes).toBe(60);
  });

  it('keeps open→merge unknown without an opened stamp, an ordered pair, or a shipped merge (2)', () => {
    const opened = (id: string, ts: string): TelemetryEvent => ({ ...base, id, kind: 'pr.opened', ts, pr });
    const mergedAt = (id: string, ts: string, number = pr.number): TelemetryEvent => ({ ...base, id, kind: 'pr.merged', ts, pr: { ...pr, number, deployedToProduction: true } });
    // pr.opened alone is a PR observation, never a session attempt.
    const lonely = rollup([opened('o1', '2026-10-25T23:00:00.000Z')]);
    expect(lonely.totals.sessions).toBe(0);
    expect(lonely.openToMerge).toBeNull();
    // Merge without an opened stamp: shipped, but open→merge stays absent.
    const noOpen = rollup([mergedAt('m1', '2026-10-26T00:00:00.000Z')]);
    expect(noOpen.prs[0]).not.toHaveProperty('openToMergeMinutes');
    expect(noOpen.openToMerge).toBeNull();
    // An opened stamp after the merge is inverted evidence — unknown, not negative.
    const inverted = rollup([opened('o1', '2026-10-27T00:00:00.000Z'), mergedAt('m1', '2026-10-26T00:00:00.000Z')]);
    expect(inverted.prs[0]).not.toHaveProperty('openToMergeMinutes');
    expect(inverted.openToMerge).toBeNull();
    // An opened stamp for a PR that never shipped contributes nothing.
    const unopened = rollup([opened('o1', '2026-10-25T23:00:00.000Z'), mergedAt('m1', '2026-10-26T00:00:00.000Z', 999)]);
    expect(unopened.prs[0]).not.toHaveProperty('openToMergeMinutes');
    expect(unopened.openToMerge).toBeNull();
  });

  it('aggregates open→merge across shipped PRs with p50/p90 (2)', () => {
    const event = (kind: 'pr.opened' | 'pr.merged', id: string, ts: string, number: number): TelemetryEvent =>
      ({ ...base, id, kind, ts, pr: kind === 'pr.merged' ? { ...pr, number, deployedToProduction: true } : { ...pr, number } });
    const r = rollup([
      event('pr.opened', 'o1', '2026-10-25T23:00:00.000Z', 1), event('pr.merged', 'm1', '2026-10-26T00:00:00.000Z', 1),
      event('pr.opened', 'o2', '2026-10-25T22:00:00.000Z', 2), event('pr.merged', 'm2', '2026-10-26T01:00:00.000Z', 2),
      event('pr.opened', 'o3', '2026-10-25T21:00:00.000Z', 3), event('pr.merged', 'm3', '2026-10-26T03:00:00.000Z', 3),
    ]);
    expect(r.openToMerge).toEqual({ samples: 3, p50Minutes: 180, p90Minutes: 324 });
    expect(r.prs.map((p) => p.openToMergeMinutes)).toEqual([60, 180, 360]);
  });
});

describe('metrics grading evidence', () => {
  it.each(['4', 'Rating: 4'])('accepts the supported rating form %s', async answer => {
    expect((await localModelRater(async () => answer).rate(item)).rating).toBe(4);
  });

  it.each(['', 'unavailable', '14', '0', '5.5', 'Error 401: denied'])('rejects an unknown or invalid model result %j', async answer => {
    await expect(localModelRater(async () => answer).rate(item)).rejects.toThrow(/invalid rating/);
  });

  it('rejects malformed Jev results instead of inventing a neutral score', async () => {
    await expect(jevRater(async () => ({ label: 'no result', confidence: 1 })).rate(item)).rejects.toThrow();
    await expect(jevRater(async () => ({ label: '5', confidence: 2 })).rate(item)).rejects.toThrow();
  });

  it('enforces concurrency and drops failed or invalid grades', async () => {
    let active = 0; let peak = 0; let calls = 0;
    const rater = { id: 'fixture', async rate() {
      active++; peak = Math.max(active, peak); const n = ++calls;
      await Promise.resolve(); active--;
      if (n === 1) throw new Error('unavailable');
      return { rating: n === 2 ? 9 : 4, rubric: 'fixture' };
    } };
    const result = await gradeBatch(Array.from({ length: 8 }, () => item), rater, { concurrency: 2 });
    expect(peak).toBe(2);
    expect(calls).toBe(8);
    expect(result).toHaveLength(6);
    expect(result.every(r => r.result.rating === 4)).toBe(true);
  });

  it.each([0, -1, NaN, Infinity, 1.5])('rejects invalid concurrency %s before grading', async concurrency => {
    await expect(gradeBatch([], localModelRater(async () => '4'), { concurrency })).rejects.toThrow(/Concurrency/);
  });

  it.each([-1, NaN, Infinity, 2])('rejects invalid sample rates %s even for empty batches', async sampleRate => {
    await expect(gradeBatch([], localModelRater(async () => '4'), { sampleRate })).rejects.toThrow(/Sample rate/);
    expect(() => sampled(pr, sampleRate)).toThrow(/Sample rate/);
  });
});
