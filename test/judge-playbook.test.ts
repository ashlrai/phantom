import { describe, expect, it } from 'vitest';
import type { AshlrConfig } from '../src/core/types.js';
import type { JudgeTrace, JudgeTracesReadResult } from '../src/core/fleet/judge-trace.js';
import {
  foldJudgeLessonPatterns,
  JUDGE_LESSON_MIN_COUNT,
  JUDGE_LESSON_MIN_DAYS,
  JUDGE_LESSON_MIN_SHARE,
  JUDGE_LESSON_WINDOW_MS,
  syncJudgePlaybookLessons,
} from '../src/core/fleet/judge-playbook.js';

const DAY = 86_400_000;
const HOUR = 3_600_000;

/** Fixed evaluation instant; the fold never reads the wall clock. */
const NOW_MS = Date.parse('2026-12-10T12:00:00.000Z');
const iso = (ms: number): string => new Date(ms).toISOString();

/** One materialized trace in the reader's output shape; valid unless a field breaks the contract. */
function trace(spec: {
  verdict?: JudgeTrace['verdict'];
  ts?: string;
  outcome?: JudgeTrace['outcome'];
  outcomeBasis?: JudgeTrace['outcomeBasis'];
  outcomeAt?: string;
  proposalId?: string;
  engine?: string;
} = {}): JudgeTrace {
  return {
    schemaVersion: 2,
    traceId: `jt-${spec.proposalId ?? 'p'}-${spec.ts ?? NOW_MS}-${spec.engine ?? 'e'}`,
    proposalId: spec.proposalId ?? 'p-1',
    judgeEngine: spec.engine ?? 'engine-a',
    verdict: spec.verdict ?? 'ship',
    scores: { value: 4, correctness: 4, scope: 4, alignment: 4 },
    fullReasoning: '',
    promptContext: '',
    reasoningState: 'not-persisted',
    promptContextState: 'not-persisted',
    ts: spec.ts ?? iso(NOW_MS - DAY),
    ...(spec.outcome !== undefined ? { outcome: spec.outcome } : {}),
    ...(spec.outcomeBasis !== undefined ? { outcomeBasis: spec.outcomeBasis } : {}),
    ...(spec.outcomeAt !== undefined ? { outcomeAt: spec.outcomeAt } : {}),
  };
}

/** n discordant outcomes for one verdict spread across `days` distinct UTC days ending NOW_MS. */
function discordantSeries(
  verdict: JudgeTrace['verdict'],
  outcome: JudgeTrace['outcome'],
  days: number,
  perDay: number,
): JudgeTrace[] {
  const rows: JudgeTrace[] = [];
  for (let d = 0; d < days; d++) {
    for (let i = 0; i < perDay; i++) {
      const at = NOW_MS - d * DAY - i * HOUR;
      rows.push(trace({
        verdict,
        proposalId: `p-${verdict}-${outcome}-${d}-${i}`,
        ts: iso(at - HOUR),
        outcome,
        outcomeAt: iso(at),
      }));
    }
  }
  return rows;
}

function readResult(traces: JudgeTrace[], overrides: Partial<JudgeTracesReadResult> = {}): JudgeTracesReadResult {
  return {
    sourceState: 'healthy',
    sourcePresent: true,
    complete: true,
    stopReasons: [],
    filesRead: 1,
    bytesRead: 1024,
    rowsScanned: traces.length,
    invalidRows: 0,
    unreadableFiles: 0,
    traces,
    ...overrides,
  };
}

const cfgOn = { foundry: { acePlaybook: true } } as unknown as AshlrConfig;
const cfgOff = { foundry: {} } as unknown as AshlrConfig;

describe('foldJudgeLessonPatterns', () => {
  it('marks a recurring discordant verdict→outcome cell material', () => {
    const patterns = foldJudgeLessonPatterns(
      discordantSeries('ship', 'rejected', JUDGE_LESSON_MIN_DAYS + 1, 1),
      NOW_MS,
    );
    expect(patterns).toHaveLength(1);
    expect(patterns[0]).toMatchObject({
      key: 'ship-rejected',
      verdict: 'ship',
      count: JUDGE_LESSON_MIN_COUNT,
      groupTotal: JUDGE_LESSON_MIN_COUNT,
      share: 1,
      days: JUDGE_LESSON_MIN_DAYS + 1,
      material: true,
    });
  });

  it('folds reverted and followed-up ship outcomes into one ship-adverse cell', () => {
    const rows = [
      ...discordantSeries('ship', 'reverted', 2, 1),
      ...discordantSeries('ship', 'followed-up', 1, 1),
    ];
    const patterns = foldJudgeLessonPatterns(rows, NOW_MS);
    expect(patterns).toHaveLength(1);
    expect(patterns[0]).toMatchObject({ key: 'ship-adverse', count: 3, days: 2, material: true });
  });

  it('suppresses cells below the count and day-span bars', () => {
    // Fewer than MIN_COUNT discordant outcomes.
    expect(foldJudgeLessonPatterns(discordantSeries('ship', 'rejected', 2, 1), NOW_MS)
      .every((p) => !p.material)).toBe(true);
    // A same-day cluster is not recurring across days.
    const sameDay = discordantSeries('ship', 'rejected', 1, JUDGE_LESSON_MIN_COUNT);
    expect(foldJudgeLessonPatterns(sameDay, NOW_MS)[0]).toMatchObject({ count: JUDGE_LESSON_MIN_COUNT, days: 1, material: false });
    // Verdicts with no outcome at all never enter the fold.
    expect(foldJudgeLessonPatterns(
      Array.from({ length: 10 }, (_, i) => trace({ verdict: 'ship', proposalId: `pending-${i}`, ts: iso(NOW_MS - DAY - i * HOUR) })),
      NOW_MS,
    )).toEqual([]);
    // The share bar is exercised only by the dormant *-merged cells: every
    // qualified ship outcome is discordant today ('merged' cannot qualify
    // without released post-merge credit), so ship shares are structurally 1.
    expect(JUDGE_LESSON_MIN_SHARE).toBeGreaterThan(0);
    expect(JUDGE_LESSON_MIN_SHARE).toBeLessThanOrEqual(1);
  });

  it('ignores agreement pairs, unqualified outcomes and out-of-window rows', () => {
    const patterns = foldJudgeLessonPatterns([
      // Caution validated: non-ship verdicts with adverse outcomes never teach.
      ...discordantSeries('review', 'rejected', 3, 1),
      ...discordantSeries('noise', 'followed-up', 3, 1),
      ...discordantSeries('harmful', 'reverted', 3, 1),
      // Unqualified 'merged' (no released credit) is invisible.
      ...discordantSeries('review', 'merged', 3, 1).map((t) => ({ ...t, outcomeBasis: 'realized-merge-v1' as const })),
      // Incompatible basis is unqualified.
      ...discordantSeries('ship', 'rejected', 3, 1).map((t) => ({ ...t, outcomeBasis: 'post-merge-observation-v1' as const })),
      // Outside the window on outcomeAt.
      ...discordantSeries('ship', 'rejected', 3, 1).map((t, i) => ({ ...t, outcomeAt: iso(NOW_MS - JUDGE_LESSON_WINDOW_MS - DAY - i * HOUR) })),
    ], NOW_MS);
    expect(patterns).toEqual([]);
  });

  it('keeps only the newest judgment per proposal', () => {
    const proposalId = 'p-rejudged';
    const rows = [
      // Older ship→rejected judgment.
      trace({ proposalId, verdict: 'ship', ts: iso(NOW_MS - 5 * DAY), outcome: 'rejected', outcomeAt: iso(NOW_MS - 4 * DAY) }),
      // Newer review→(no discordant outcome) judgment supersedes it.
      trace({ proposalId, verdict: 'review', ts: iso(NOW_MS - 2 * DAY), outcome: 'rejected', outcomeAt: iso(NOW_MS - DAY) }),
      // Two more fresh ship→rejected on other proposals for materiality.
      ...discordantSeries('ship', 'rejected', 1, 2),
    ];
    const patterns = foldJudgeLessonPatterns(rows, NOW_MS);
    const shipRejected = patterns.find((p) => p.key === 'ship-rejected');
    // The re-judged proposal counts once — as 'review', not 'ship'.
    expect(shipRejected?.count).toBe(2);
    expect(shipRejected?.material).toBe(false);
  });
});

describe('syncJudgePlaybookLessons', () => {
  const writer = () => {
    const deltas: { section: string; text: string }[] = [];
    let curates = 0;
    return {
      deltas,
      get curates() { return curates; },
      addDelta: (section: 'judge', text: string) => { deltas.push({ section, text }); },
      curate: () => { curates += 1; },
    };
  };

  it('skips without writes when acePlaybook is off', () => {
    const w = writer();
    const result = syncJudgePlaybookLessons(cfgOff, {
      nowMs: NOW_MS,
      _readTracesFn: () => readResult(discordantSeries('ship', 'rejected', 3, 1)),
      _addDeltaFn: w.addDelta,
      _curateFn: w.curate,
    });
    expect(result).toMatchObject({ status: 'skipped', reason: 'acePlaybook-off', wrote: 0 });
    expect(w.deltas).toEqual([]);
    expect(w.curates).toBe(0);
  });

  it('writes one stable lesson per material pattern and curates once', () => {
    const w = writer();
    const result = syncJudgePlaybookLessons(cfgOn, {
      nowMs: NOW_MS,
      _readTracesFn: () => readResult([
        // ship→reverted on two days plus ship→followed-up on one: three
        // discordant ship outcomes across two UTC days — material.
        ...discordantSeries('ship', 'reverted', 2, 1),
        ...discordantSeries('ship', 'followed-up', 1, 1),
        // Two ship→rejected stay below the count bar — no second lesson.
        ...discordantSeries('ship', 'rejected', 1, 2),
      ]),
      _addDeltaFn: w.addDelta,
      _curateFn: w.curate,
    });
    expect(result.status).toBe('ok');
    expect(result.wrote).toBe(1);
    expect(result.patterns.map((p) => p.key)).toEqual(['ship-adverse']);
    expect(w.deltas).toHaveLength(1);
    expect(w.deltas[0]!.section).toBe('judge');
    expect(w.deltas[0]!.text).toContain("'ship' verdicts");
    expect(w.deltas[0]!.text).toContain('reverted');
    expect(w.curates).toBe(1);
  });

  it('writes nothing when no pattern is material or the read is degraded', () => {
    const w = writer();
    const quiet = syncJudgePlaybookLessons(cfgOn, {
      nowMs: NOW_MS,
      _readTracesFn: () => readResult(discordantSeries('review', 'rejected', 3, 1)),
      _addDeltaFn: w.addDelta,
      _curateFn: w.curate,
    });
    expect(quiet).toMatchObject({ status: 'ok', wrote: 0, qualifiedOutcomes: 3 });
    expect(w.deltas).toEqual([]);

    const degraded = syncJudgePlaybookLessons(cfgOn, {
      nowMs: NOW_MS,
      _readTracesFn: () => readResult(discordantSeries('ship', 'rejected', 3, 1), { sourceState: 'degraded', complete: false }),
      _addDeltaFn: w.addDelta,
      _curateFn: w.curate,
    });
    expect(degraded).toMatchObject({ status: 'degraded', wrote: 0 });
    expect(w.deltas).toEqual([]);
    expect(w.curates).toBe(0);
  });

  it('treats a missing ledger as a clean empty source and honours abort', () => {
    const w = writer();
    const missing = syncJudgePlaybookLessons(cfgOn, {
      nowMs: NOW_MS,
      _readTracesFn: () => readResult([], { sourceState: 'missing', sourcePresent: false }),
      _addDeltaFn: w.addDelta,
      _curateFn: w.curate,
    });
    expect(missing).toMatchObject({ status: 'ok', wrote: 0 });

    const controller = new AbortController();
    controller.abort();
    const aborted = syncJudgePlaybookLessons(cfgOn, {
      nowMs: NOW_MS,
      signal: controller.signal,
      _readTracesFn: () => readResult(discordantSeries('ship', 'rejected', 3, 1)),
      _addDeltaFn: w.addDelta,
      _curateFn: w.curate,
    });
    expect(aborted).toMatchObject({ status: 'skipped' });
    expect(w.deltas).toEqual([]);
  });

  it('never throws when the trace read or playbook write fails', () => {
    const result = syncJudgePlaybookLessons(cfgOn, {
      nowMs: NOW_MS,
      _readTracesFn: () => { throw new Error('ledger exploded'); },
    });
    expect(result.status).toBe('degraded');

    const w = writer();
    const writeFail = syncJudgePlaybookLessons(cfgOn, {
      nowMs: NOW_MS,
      _readTracesFn: () => readResult(discordantSeries('ship', 'rejected', 3, 1)),
      _addDeltaFn: () => { throw new Error('playbook unwritable'); },
      _curateFn: w.curate,
    });
    expect(writeFail.status).toBe('degraded');
  });
});
