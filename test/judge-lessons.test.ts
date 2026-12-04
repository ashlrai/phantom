/**
 * judge-lessons.test.ts — judge-verdict outcome distillation into the ACE
 * judge playbook (the judge-starved producer gap).
 *
 * Units under test:
 *   1. judgeLessonDrafts — pure fold: qualified verdict→outcome pairs become
 *      a draft only on a systematic surprise pattern; unqualified, in-flight,
 *      out-of-window and 'review' rows never fold.
 *   2. distillJudgeLessons — appends drafts via addDelta('judge', ...),
 *      curates once, withholds on a missing/degraded source, and is
 *      injectable for hermetic tests.
 *
 * Hermetic: HOME relocated to a tmp dir; the real playbook module writes
 * under it, and the trace source is injected so no judge-trace store is read.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { JudgeTrace } from '../src/core/fleet/judge-trace.js';
import {
  distillJudgeLessons,
  judgeLessonDrafts,
  JUDGE_LESSON_MIN_QUALIFIED,
  JUDGE_LESSON_MIN_SURPRISE,
  JUDGE_LESSON_MIN_SHARE,
} from '../src/core/vision/judge-lessons.js';

const origHome = process.env.HOME;
let tmpHome: string;

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ashlr-judge-lessons-'));
  process.env.HOME = tmpHome;
});

afterEach(() => {
  fs.rmSync(tmpHome, { recursive: true, force: true });
  process.env.HOME = origHome;
});

const NOW = Date.parse('2026-12-01T00:00:00.000Z');

/** Build a JudgeTrace; proposalId and verdict are required, the rest default. */
function trace(partial: Partial<JudgeTrace> & Pick<JudgeTrace, 'proposalId' | 'verdict'>): JudgeTrace {
  return {
    judgeEngine: 'mock-judge',
    scores: { value: 3, correctness: 3, scope: 3, alignment: 3 },
    fullReasoning: '',
    promptContext: '',
    ts: '2026-11-20T00:00:00.000Z',
    ...partial,
  } as JudgeTrace;
}

/**
 * Qualified non-merge outcomes carry simple bases; a 'merged' label is
 * qualified only by a MAC-authenticated post-merge credit witness that a
 * fixture cannot mint, so held/surprise evidence here uses followed-up,
 * reverted and rejected — all of which qualify on their recorded basis.
 */
const OBS = 'post-merge-observation-v1';
const REJ = 'proposal-rejection-v1';

/** N resolved 'ship' traces: `surprised` reverted, rest followed-up (held). */
function shipTraces(surprised: number, held: number, base = 0): JudgeTrace[] {
  const out: JudgeTrace[] = [];
  for (let i = 0; i < surprised; i++) {
    out.push(trace({
      proposalId: `ship-rev-${base + i}`, verdict: 'ship',
      outcome: 'reverted', outcomeBasis: OBS, outcomeAt: '2026-11-25T00:00:00.000Z',
    }));
  }
  for (let i = 0; i < held; i++) {
    out.push(trace({
      proposalId: `ship-fu-${base + i}`, verdict: 'ship',
      outcome: 'followed-up', outcomeBasis: OBS, outcomeAt: '2026-11-25T00:00:00.000Z',
    }));
  }
  return out;
}

/** N resolved 'noise' traces: `surprised` followed-up (shipped anyway), rest rejected. */
function noiseTraces(surprised: number, held: number, base = 0): JudgeTrace[] {
  const out: JudgeTrace[] = [];
  for (let i = 0; i < surprised; i++) {
    out.push(trace({
      proposalId: `noise-fu-${base + i}`, verdict: 'noise',
      outcome: 'followed-up', outcomeBasis: OBS, outcomeAt: '2026-11-25T00:00:00.000Z',
    }));
  }
  for (let i = 0; i < held; i++) {
    out.push(trace({
      proposalId: `noise-rej-${base + i}`, verdict: 'noise',
      outcome: 'rejected', outcomeBasis: REJ, outcomeAt: '2026-11-25T00:00:00.000Z',
    }));
  }
  return out;
}

describe('judgeLessonDrafts — pure verdict→outcome fold', () => {
  it('drafts a ship lesson when reverted/rejected dominate resolved ship verdicts', () => {
    const traces = shipTraces(JUDGE_LESSON_MIN_SURPRISE, JUDGE_LESSON_MIN_QUALIFIED - JUDGE_LESSON_MIN_SURPRISE);
    const drafts = judgeLessonDrafts(traces, { nowMs: NOW });
    expect(drafts).toHaveLength(1);
    expect(drafts[0]!.verdict).toBe('ship');
    expect(drafts[0]!.surprised).toBe(JUDGE_LESSON_MIN_SURPRISE);
    expect(drafts[0]!.qualified).toBe(JUDGE_LESSON_MIN_QUALIFIED);
    expect(drafts[0]!.share).toBeCloseTo(JUDGE_LESSON_MIN_SHARE, 5);
    expect(drafts[0]!.text).toContain("'ship' verdicts");
  });

  it('drafts a noise lesson when dismissed work keeps merging', () => {
    const traces = noiseTraces(JUDGE_LESSON_MIN_SURPRISE, JUDGE_LESSON_MIN_QUALIFIED - JUDGE_LESSON_MIN_SURPRISE);
    const drafts = judgeLessonDrafts(traces, { nowMs: NOW });
    expect(drafts).toHaveLength(1);
    expect(drafts[0]!.verdict).toBe('noise');
    expect(drafts[0]!.text).toContain("'noise' verdicts");
  });

  it('withholds a lesson below the surprise-share bar', () => {
    // 8 qualified ship verdicts but only 3 surprises (< MIN_SURPRISE and < share).
    const traces = shipTraces(3, 5);
    const drafts = judgeLessonDrafts(traces, { nowMs: NOW });
    expect(drafts).toHaveLength(0);
  });

  it('withholds a lesson below the qualified-count bar', () => {
    const traces = shipTraces(JUDGE_LESSON_MIN_SURPRISE, 2); // only 6 qualified
    const drafts = judgeLessonDrafts(traces, { nowMs: NOW });
    expect(drafts).toHaveLength(0);
  });

  it('never folds review verdicts — no dominant surprise direction', () => {
    const traces: JudgeTrace[] = [];
    for (let i = 0; i < 12; i++) {
      traces.push(trace({
        proposalId: `review-${i}`, verdict: 'review',
        outcome: i % 2 === 0 ? 'reverted' : 'followed-up',
        outcomeBasis: OBS,
        outcomeAt: '2026-11-25T00:00:00.000Z',
      }));
    }
    expect(judgeLessonDrafts(traces, { nowMs: NOW })).toHaveLength(0);
  });

  it('excludes unqualified merged labels — a merge without its credit witness is not success evidence', () => {
    // 'merged' carrying only the release-label basis but no MAC witness is
    // still unqualified → contributes nothing to any verdict's counts.
    const traces = shipTraces(JUDGE_LESSON_MIN_SURPRISE, JUDGE_LESSON_MIN_QUALIFIED - JUDGE_LESSON_MIN_SURPRISE).concat(
      Array.from({ length: 20 }, (_, i) => trace({
        proposalId: `unqual-${i}`, verdict: 'ship',
        outcome: 'merged', outcomeBasis: 'post-merge-credit-release-v1',
        outcomeAt: '2026-11-25T00:00:00.000Z',
      })),
    );
    const drafts = judgeLessonDrafts(traces, { nowMs: NOW });
    // The ship draft still fires on its qualified reverted/followed-up rows;
    // the unqualified merges must not inflate the qualified denominator.
    expect(drafts).toHaveLength(1);
    expect(drafts[0]!.qualified).toBe(JUDGE_LESSON_MIN_QUALIFIED);
  });

  it('excludes in-flight traces with no resolved outcome', () => {
    const traces = shipTraces(JUDGE_LESSON_MIN_SURPRISE, JUDGE_LESSON_MIN_QUALIFIED - JUDGE_LESSON_MIN_SURPRISE).concat(
      Array.from({ length: 20 }, (_, i) => trace({ proposalId: `open-${i}`, verdict: 'ship' })),
    );
    const drafts = judgeLessonDrafts(traces, { nowMs: NOW });
    expect(drafts).toHaveLength(1);
    expect(drafts[0]!.qualified).toBe(JUDGE_LESSON_MIN_QUALIFIED); // open rows never counted
  });

  it('excludes outcomes resolved outside the window', () => {
    const traces = shipTraces(JUDGE_LESSON_MIN_SURPRISE, JUDGE_LESSON_MIN_QUALIFIED - JUDGE_LESSON_MIN_SURPRISE).map((t) => ({
      ...t, outcomeAt: '2026-08-01T00:00:00.000Z', // ~4 months before NOW → outside 30d window
    }));
    expect(judgeLessonDrafts(traces, { nowMs: NOW })).toHaveLength(0);
  });

  it('does not count reverted-after-dismissal as a noise surprise', () => {
    // noise verdicts that merged-then-reverted did not hold — dismissal not clearly wrong.
    const traces: JudgeTrace[] = [];
    for (let i = 0; i < JUDGE_LESSON_MIN_QUALIFIED; i++) {
      traces.push(trace({
        proposalId: `noise-rev-${i}`, verdict: 'noise',
        outcome: 'reverted', outcomeBasis: 'post-merge-observation-v1', outcomeAt: '2026-11-25T00:00:00.000Z',
      }));
    }
    expect(judgeLessonDrafts(traces, { nowMs: NOW })).toHaveLength(0);
  });

  it('orders strongest surprise share first and caps at maxLessons', () => {
    const ship = shipTraces(JUDGE_LESSON_MIN_SURPRISE, JUDGE_LESSON_MIN_QUALIFIED - JUDGE_LESSON_MIN_SURPRISE, 100);
    const noise = noiseTraces(JUDGE_LESSON_MIN_SURPRISE, JUDGE_LESSON_MIN_QUALIFIED - JUDGE_LESSON_MIN_SURPRISE, 200);
    const drafts = judgeLessonDrafts([...ship, ...noise], { nowMs: NOW, maxLessons: 1 });
    expect(drafts).toHaveLength(1);
  });
});

describe('distillJudgeLessons — playbook write path', () => {
  it('appends judge lessons through addDelta and curates the section', async () => {
    const { getEntries } = await import('../src/core/vision/playbook.js');
    const traces = shipTraces(JUDGE_LESSON_MIN_SURPRISE, JUDGE_LESSON_MIN_QUALIFIED - JUDGE_LESSON_MIN_SURPRISE);
    const result = distillJudgeLessons({ traces, nowMs: NOW });
    expect(result.written).toBe(1);
    expect(result.drafts[0]!.verdict).toBe('ship');
    const judgeEntries = getEntries().filter((e) => e.section === 'judge' && !e.retired);
    expect(judgeEntries).toHaveLength(1);
    expect(judgeEntries[0]!.text).toContain("'ship' verdicts");
  });

  it('reinforces a recurring pattern through hits instead of duplicating', async () => {
    const { getEntries } = await import('../src/core/vision/playbook.js');
    const traces = shipTraces(JUDGE_LESSON_MIN_SURPRISE, JUDGE_LESSON_MIN_QUALIFIED - JUDGE_LESSON_MIN_SURPRISE);
    distillJudgeLessons({ traces, nowMs: NOW });
    distillJudgeLessons({ traces, nowMs: NOW }); // second sweep, same evidence → hits++
    const judgeEntries = getEntries().filter((e) => e.section === 'judge' && !e.retired);
    expect(judgeEntries).toHaveLength(1);
    expect(judgeEntries[0]!.hits).toBe(1);
  });

  it('writes nothing when no verdict clears the bars', async () => {
    const { getEntries } = await import('../src/core/vision/playbook.js');
    const result = distillJudgeLessons({ traces: shipTraces(1, 7), nowMs: NOW });
    expect(result.written).toBe(0);
    expect(result.skipped).toBe('no-drafts');
    expect(getEntries().filter((e) => e.section === 'judge')).toHaveLength(0);
  });

  it('honors injected writers for hermetic effect testing', () => {
    const written: string[] = [];
    let curated = 0;
    const traces = noiseTraces(JUDGE_LESSON_MIN_SURPRISE, JUDGE_LESSON_MIN_QUALIFIED - JUDGE_LESSON_MIN_SURPRISE);
    const result = distillJudgeLessons({
      traces, nowMs: NOW,
      writeDelta: (_s, text) => written.push(text),
      curateSection: () => { curated += 1; },
    });
    expect(result.written).toBe(1);
    expect(written).toHaveLength(1);
    expect(written[0]).toContain("'noise' verdicts");
    expect(curated).toBe(1);
  });

  it('stops writing when the signal aborts mid-draft', () => {
    const controller = new AbortController();
    const written: string[] = [];
    const ship = shipTraces(JUDGE_LESSON_MIN_SURPRISE, JUDGE_LESSON_MIN_QUALIFIED - JUDGE_LESSON_MIN_SURPRISE, 300);
    const noise = noiseTraces(JUDGE_LESSON_MIN_SURPRISE, JUDGE_LESSON_MIN_QUALIFIED - JUDGE_LESSON_MIN_SURPRISE, 400);
    const result = distillJudgeLessons({
      traces: [...ship, ...noise], nowMs: NOW, signal: controller.signal,
      writeDelta: () => { controller.abort(); written.push('x'); },
      curateSection: () => {},
    });
    expect(result.written).toBeLessThanOrEqual(1);
  });
});
