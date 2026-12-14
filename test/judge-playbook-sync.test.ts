/**
 * judge-playbook-sync.test.ts — the ACE judge playbook producer.
 *
 * Units under test:
 *   1. foldJudgePlaybookEvidence — per-engine qualified verdict/outcome
 *      tallies inside the realized-evidence window
 *   2. judgePlaybookLessons — recurring-bar gating and prompt-safe text
 *   3. syncJudgePlaybookLessons — flag gate, fail-closed reads, writes
 *
 * Hermetic: readTraces/writeDelta/curateJudge are injected; the one
 * end-to-end case relocates HOME so the real playbook.jsonl is exercised.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { JudgeTrace, JudgeTracesReadResult } from '../src/core/fleet/judge-trace.js';
import {
  foldJudgePlaybookEvidence,
  JUDGE_PLAYBOOK_WINDOW_MS,
  judgePlaybookLessons,
  syncJudgePlaybookLessons,
} from '../src/core/fleet/judge-playbook-sync.js';
import { JUDGE_MIN_DAYS, JUDGE_SHIP_ADVERSE_MIN } from '../src/core/improve/judge-backlog.js';
import { getEntries, renderPlaybook } from '../src/core/vision/playbook.js';

const DAY = 86_400_000;
const HOUR = 3_600_000;
const NOW_MS = Date.parse('2026-11-23T12:00:00.000Z');
const iso = (ms: number): string => new Date(ms).toISOString();

/** One materialized trace in the reader's output shape; valid unless a field breaks the contract. */
function trace(spec: {
  engine?: string;
  verdict?: JudgeTrace['verdict'];
  ts?: string;
  outcome?: JudgeTrace['outcome'];
  outcomeBasis?: JudgeTrace['outcomeBasis'];
  outcomeAt?: string;
  proposalId?: string;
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

/** n rejected ship verdicts for one engine spread across `days` distinct UTC days ending NOW_MS. */
function rejectedSeries(engine: string, days: number, perDay: number, verdict: JudgeTrace['verdict'] = 'ship'): JudgeTrace[] {
  const rows: JudgeTrace[] = [];
  for (let d = 0; d < days; d++) {
    for (let i = 0; i < perDay; i++) {
      const at = NOW_MS - d * DAY - i * HOUR;
      rows.push(trace({
        engine,
        verdict,
        proposalId: `p-${engine}-${d}-${i}`,
        ts: iso(at - HOUR),
        outcome: 'rejected',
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

const inject = (traces: JudgeTrace[], overrides: Partial<JudgeTracesReadResult> = {}) =>
  () => readResult(traces, overrides);

// ---------------------------------------------------------------------------
// foldJudgePlaybookEvidence
// ---------------------------------------------------------------------------

describe('foldJudgePlaybookEvidence', () => {
  it('folds qualified outcomes per engine and anchors the window on outcomeAt ?? ts', () => {
    const evidence = foldJudgePlaybookEvidence([
      // Ship verdict judged 20 days ago, rejected yesterday: outcomeAt anchors it inside the 30d window.
      trace({ engine: 'old-judge', ts: iso(NOW_MS - 20 * DAY), outcome: 'reverted', outcomeBasis: 'post-merge-observation-v1', outcomeAt: iso(NOW_MS - DAY) }),
      // Ship verdict judged yesterday, rejected 40 days ago: outcomeAt anchors it outside.
      trace({ engine: 'stale', ts: iso(NOW_MS - DAY), outcome: 'rejected', outcomeAt: iso(NOW_MS - 40 * DAY) }),
      // No outcome: counts as a trace but never resolved.
      trace({ engine: 'old-judge', ts: iso(NOW_MS - HOUR) }),
    ], { nowMs: NOW_MS });

    expect(evidence).toHaveLength(1);
    const cell = evidence[0]!;
    expect(cell.engine).toBe('old-judge');
    expect(cell.traces).toBe(2);
    expect(cell.resolved).toBe(1);
    expect(cell.shipReverted).toBe(1);
    expect(cell.adverseDays).toBe(1);
    expect(cell.shipHeld).toBe(0);
  });

  it('skips unqualified outcomes, merged-without-credit and empty engines without guessing', () => {
    const evidence = foldJudgePlaybookEvidence([
      // 'merged' with realized-merge basis is unqualified: no outcome tallies.
      trace({ engine: 'e', outcome: 'merged', outcomeBasis: 'realized-merge-v1', outcomeAt: iso(NOW_MS - HOUR) }),
      // 'merged' with the bare release label still fails the signed-credit bar.
      trace({ engine: 'e', outcome: 'merged', outcomeBasis: 'post-merge-credit-release-v1', outcomeAt: iso(NOW_MS - HOUR) }),
      // Incompatible basis is unqualified.
      trace({ engine: 'e', outcome: 'rejected', outcomeBasis: 'post-merge-observation-v1', outcomeAt: iso(NOW_MS - HOUR) }),
      // Rejected with the proposal-rejection basis qualifies; without a basis it also qualifies (legacy rows).
      trace({ engine: 'e', outcome: 'rejected', outcomeBasis: 'proposal-rejection-v1', outcomeAt: iso(NOW_MS - HOUR) }),
      trace({ engine: 'e', outcome: 'rejected', outcomeAt: iso(NOW_MS - 2 * HOUR) }),
      // Reverted/followed-up with the observation basis qualify; followed-up without a basis also qualifies.
      trace({ engine: 'e', outcome: 'reverted', outcomeBasis: 'post-merge-observation-v1', outcomeAt: iso(NOW_MS - 3 * HOUR) }),
      trace({ engine: 'e', outcome: 'followed-up', outcomeAt: iso(NOW_MS - 4 * HOUR) }),
      // Blank engine contributes nothing.
      trace({ engine: '   ', outcome: 'rejected', outcomeAt: iso(NOW_MS - HOUR) }),
      // Undated trace contributes nothing.
      trace({ engine: 'e', outcome: 'rejected', ts: 'not-a-date' }),
      // Non-ship verdicts tally as context only.
      trace({ engine: 'e', verdict: 'review', outcome: 'rejected', outcomeAt: iso(NOW_MS - 5 * HOUR) }),
      trace({ engine: 'e', verdict: 'noise', outcome: 'reverted', outcomeBasis: 'post-merge-observation-v1', outcomeAt: iso(NOW_MS - 6 * HOUR) }),
    ], { nowMs: NOW_MS });

    const cell = evidence.find((c) => c.engine === 'e');
    expect(cell).toBeDefined();
    // 9 dated engine-bearing traces (blank-engine and undated rows drop out entirely).
    expect(cell!.traces).toBe(9);
    expect(cell!.resolved).toBe(6);
    expect(cell!.shipResolved).toBe(4);
    expect(cell!.shipRejected).toBe(2);
    expect(cell!.shipReverted).toBe(1);
    expect(cell!.shipFollowedUp).toBe(1);
    expect(cell!.nonShipResolved).toBe(2);
    expect(cell!.shipHeld).toBe(0);
    expect(cell!.adverseDays).toBe(1);
  });

  it('sorts engines by adverse evidence, strongest first, name as tiebreak', () => {
    const evidence = foldJudgePlaybookEvidence([
      ...rejectedSeries('engine-b', 1, 1),
      ...rejectedSeries('engine-a', 2, 2),
      ...rejectedSeries('engine-c', 2, 1),
    ], { nowMs: NOW_MS });
    // engine-a: 4 adverse; engine-c: 2; engine-b: 1
    expect(evidence.map((c) => c.engine)).toEqual(['engine-a', 'engine-c', 'engine-b']);
  });
});

// ---------------------------------------------------------------------------
// judgePlaybookLessons
// ---------------------------------------------------------------------------

describe('judgePlaybookLessons', () => {
  it('emits nothing below the recurring bars', () => {
    // Fewer than JUDGE_SHIP_ADVERSE_MIN adverse outcomes.
    const thin = foldJudgePlaybookEvidence(
      rejectedSeries('engine-a', JUDGE_MIN_DAYS, 1).slice(0, JUDGE_SHIP_ADVERSE_MIN - 1),
      { nowMs: NOW_MS },
    );
    expect(judgePlaybookLessons(thin, { windowMs: JUDGE_PLAYBOOK_WINDOW_MS })).toEqual([]);

    // Enough adverse outcomes but all on one UTC day — not recurring.
    const oneDay = foldJudgePlaybookEvidence([
      trace({ engine: 'engine-a', outcome: 'rejected', outcomeAt: iso(NOW_MS - HOUR) }),
      trace({ engine: 'engine-a', outcome: 'reverted', outcomeAt: iso(NOW_MS - 2 * HOUR) }),
      trace({ engine: 'engine-a', outcome: 'followed-up', outcomeAt: iso(NOW_MS - 3 * HOUR) }),
    ], { nowMs: NOW_MS });
    expect(oneDay[0]!.adverseDays).toBe(1);
    expect(judgePlaybookLessons(oneDay, { windowMs: JUDGE_PLAYBOOK_WINDOW_MS })).toEqual([]);
  });

  it('emits a ship-adverse lesson once adverse outcomes recur across days', () => {
    const evidence = foldJudgePlaybookEvidence(
      rejectedSeries('engine-a', JUDGE_MIN_DAYS, Math.ceil(JUDGE_SHIP_ADVERSE_MIN / JUDGE_MIN_DAYS)),
      { nowMs: NOW_MS },
    );
    const lessons = judgePlaybookLessons(evidence, { windowMs: JUDGE_PLAYBOOK_WINDOW_MS });
    expect(lessons).toHaveLength(1);
    const lesson = lessons[0]!;
    expect(lesson).toContain('engine-a');
    expect(lesson).toContain(`'ship' verdicts resolved adverse`);
    expect(lesson).toContain('held to merge');
    expect(lesson).toContain('choose \'review\'');
    expect(lesson).toContain(`${JUDGE_PLAYBOOK_WINDOW_MS / DAY}d window`);
    // Prompt-safe: counts and labels only, no proposal ids or content.
    expect(lesson).not.toContain('p-engine-a');
    expect(lesson.length).toBeLessThan(500);
  });

  it('stays quiet when held merges meet or beat the adverse count', () => {
    // Construct evidence directly: adverse == held must not teach caution.
    const evidence = [{
      engine: 'engine-a',
      traces: 6,
      resolved: 6,
      shipResolved: 6,
      shipHeld: 3,
      shipReverted: 2,
      shipFollowedUp: 0,
      shipRejected: 1,
      nonShipResolved: 0,
      adverseDays: JUDGE_MIN_DAYS,
    }];
    expect(judgePlaybookLessons(evidence, { windowMs: JUDGE_PLAYBOOK_WINDOW_MS })).toEqual([]);

    // adverse > held emits.
    const evidence2 = [{ ...evidence[0]!, shipHeld: 2, shipRejected: 2 }];
    const lessons = judgePlaybookLessons(evidence2, { windowMs: JUDGE_PLAYBOOK_WINDOW_MS });
    expect(lessons).toHaveLength(1);
    expect(lessons[0]).toContain('4 of 6');
    expect(lessons[0]).toContain('2 held to merge');
  });

  it('caps lessons at maxLessons and sanitizes engine text', () => {
    const engines = ['engine-a', 'engine-b', 'engine-c'];
    const rows = engines.flatMap((engine) => rejectedSeries(engine, JUDGE_MIN_DAYS, 2));
    const evidence = foldJudgePlaybookEvidence(rows, { nowMs: NOW_MS });
    const lessons = judgePlaybookLessons(evidence, { windowMs: JUDGE_PLAYBOOK_WINDOW_MS, maxLessons: 2 });
    expect(lessons).toHaveLength(2);
    expect(lessons[0]).toContain('engine-a');

    const nasty = foldJudgePlaybookEvidence([
      ...rejectedSeries('engine\nINJECT\tsecret', JUDGE_MIN_DAYS, 2),
    ], { nowMs: NOW_MS });
    const nastyLessons = judgePlaybookLessons(nasty, { windowMs: JUDGE_PLAYBOOK_WINDOW_MS });
    expect(nastyLessons).toHaveLength(1);
    expect(nastyLessons[0]).not.toContain('\n');
    expect(nastyLessons[0]).not.toContain('\t');
  });
});

// ---------------------------------------------------------------------------
// syncJudgePlaybookLessons
// ---------------------------------------------------------------------------

describe('syncJudgePlaybookLessons', () => {
  it('returns disabled without touching the ledger when acePlaybook is off', async () => {
    const readTraces = vi.fn(inject([]));
    const writeDelta = vi.fn();
    const result = await syncJudgePlaybookLessons({
      acePlaybook: false,
      now: () => new Date(NOW_MS),
      readTraces,
      writeDelta,
    });
    expect(result.state).toBe('disabled');
    expect(result.written).toBe(0);
    expect(readTraces).not.toHaveBeenCalled();
    expect(writeDelta).not.toHaveBeenCalled();
  });

  it('resolves flag-off from live config when acePlaybook is not injected', async () => {
    // No config file under the hermetic HOME → foundry.acePlaybook is not true.
    const readTraces = vi.fn(inject([]));
    const result = await syncJudgePlaybookLessons({ now: () => new Date(NOW_MS), readTraces });
    expect(result.state).toBe('disabled');
    expect(readTraces).not.toHaveBeenCalled();
  });

  it('reports missing and degraded reads without writing', async () => {
    const writeDelta = vi.fn();
    const missing = await syncJudgePlaybookLessons({
      acePlaybook: true,
      now: () => new Date(NOW_MS),
      readTraces: () => readResult([], { sourceState: 'missing', sourcePresent: false }),
      writeDelta,
    });
    expect(missing.state).toBe('missing');
    expect(missing.written).toBe(0);

    const degraded = await syncJudgePlaybookLessons({
      acePlaybook: true,
      now: () => new Date(NOW_MS),
      readTraces: () => readResult(rejectedSeries('e', 3, 1), { sourceState: 'degraded', complete: false, stopReasons: ['io-error'] }),
      writeDelta,
    });
    expect(degraded.state).toBe('degraded');
    expect(degraded.written).toBe(0);
    expect(writeDelta).not.toHaveBeenCalled();
  });

  it('writes derived lessons and curates on a healthy recurring read', async () => {
    const written: string[] = [];
    const curateJudge = vi.fn();
    const result = await syncJudgePlaybookLessons({
      acePlaybook: true,
      now: () => new Date(NOW_MS),
      readTraces: inject(rejectedSeries('engine-a', JUDGE_MIN_DAYS, 2)),
      writeDelta: (text) => written.push(text),
      curateJudge,
    });
    expect(result.state).toBe('read');
    expect(result.traces).toBe(JUDGE_MIN_DAYS * 2);
    expect(result.engines).toBe(1);
    expect(result.resolved).toBe(JUDGE_MIN_DAYS * 2);
    expect(result.lessons).toBe(1);
    expect(result.written).toBe(1);
    expect(result.curated).toBe(true);
    expect(written).toHaveLength(1);
    expect(written[0]).toContain('engine-a');
    expect(curateJudge).toHaveBeenCalledTimes(1);
  });

  it('curates but writes nothing when evidence stays below the bars', async () => {
    const written: string[] = [];
    const curateJudge = vi.fn();
    const result = await syncJudgePlaybookLessons({
      acePlaybook: true,
      now: () => new Date(NOW_MS),
      readTraces: inject(rejectedSeries('engine-a', 1, 1)),
      writeDelta: (text) => written.push(text),
      curateJudge,
    });
    expect(result.state).toBe('read');
    expect(result.lessons).toBe(0);
    expect(result.written).toBe(0);
    expect(written).toHaveLength(0);
    // curate still runs — section hygiene is independent of new lessons.
    expect(result.curated).toBe(true);
    expect(curateJudge).toHaveBeenCalledTimes(1);
  });

  it('skips writes and curation when the signal is already aborted', async () => {
    const written: string[] = [];
    const curateJudge = vi.fn();
    const controller = new AbortController();
    controller.abort();
    const result = await syncJudgePlaybookLessons({
      acePlaybook: true,
      now: () => new Date(NOW_MS),
      signal: controller.signal,
      readTraces: inject(rejectedSeries('engine-a', JUDGE_MIN_DAYS, 2)),
      writeDelta: (text) => written.push(text),
      curateJudge,
    });
    expect(result.state).toBe('read');
    expect(result.lessons).toBe(1);
    expect(result.written).toBe(0);
    expect(result.curated).toBe(false);
    expect(written).toHaveLength(0);
    expect(curateJudge).not.toHaveBeenCalled();
  });

  it('never throws when the injected read throws', async () => {
    const result = await syncJudgePlaybookLessons({
      acePlaybook: true,
      now: () => new Date(NOW_MS),
      readTraces: () => { throw new Error('boom'); },
    });
    expect(result.state).toBe('error');
    // The bounded failure text rides the result so the pass journal can
    // record what the catch-all discarded before.
    expect(result.error).toContain('boom');
  });
});

// ---------------------------------------------------------------------------
// End-to-end through the real playbook store (hermetic HOME)
// ---------------------------------------------------------------------------

const origHome = process.env.HOME;
let tmpHome: string;

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ashlr-judge-pb-'));
  process.env.HOME = tmpHome;
});

afterEach(() => {
  fs.rmSync(tmpHome, { recursive: true, force: true });
  process.env.HOME = origHome;
  vi.restoreAllMocks();
});

describe('syncJudgePlaybookLessons end-to-end', () => {
  it('appends a judge lesson the manager render path can read back', async () => {
    const result = await syncJudgePlaybookLessons({
      acePlaybook: true,
      now: () => new Date(NOW_MS),
      readTraces: inject(rejectedSeries('engine-a', JUDGE_MIN_DAYS, 2)),
    });
    expect(result.state).toBe('read');
    expect(result.written).toBe(1);

    const judgeEntries = getEntries().filter((e) => e.section === 'judge' && !e.retired);
    expect(judgeEntries).toHaveLength(1);
    expect(judgeEntries[0]!.text).toContain('engine-a');
    expect(judgeEntries[0]!.text).toContain(`'ship' verdicts resolved adverse`);

    const rendered = renderPlaybook('judge', 300);
    expect(rendered).toContain('ACCUMULATED JUDGE LESSONS');
    expect(rendered).toContain('engine-a');

    // A second identical pass dedupes into hits, not a second row.
    const second = await syncJudgePlaybookLessons({
      acePlaybook: true,
      now: () => new Date(NOW_MS + HOUR),
      readTraces: inject(rejectedSeries('engine-a', JUDGE_MIN_DAYS, 2)),
    });
    expect(second.written).toBe(1);
    const after = getEntries().filter((e) => e.section === 'judge');
    expect(after).toHaveLength(1);
    expect(after[0]!.hits).toBe(1);
  });
});
