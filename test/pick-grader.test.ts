/** RQ-PSEL-3-GRADER — pick grading, weight updates and the daily accuracy line. */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  formatPickAccuracyLine, gradePicks, pickGraderPaths, predict, realizedScore,
  runPickGrader, updateWeights, type PickGrade, type PickRecord, type PickSignals,
} from '../src/core/fleet/pick-grader.js';

const H = 3_600_000;
const win: PickSignals = { merged: true, used: true, stars: 100, installs: 100 };
const lose: PickSignals = { merged: false, used: false, stars: 0, installs: 0 };
const pick = (id: string, pickedAt: number, f = { a: 1 }): PickRecord => ({ id, pickedAt, features: f });

let home: string;
beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'pick-grader-')); });
afterEach(() => rmSync(home, { recursive: true, force: true }));

describe('realizedScore / predict', () => {
  it('spans 0..1 and ignores junk numbers', () => {
    expect(realizedScore(lose)).toBe(0);
    expect(realizedScore(win)).toBeCloseTo(1);
    expect(realizedScore({ ...lose, stars: NaN, installs: -5 })).toBe(0);
  });
  it('clamps predictions and treats unknown features as weight 0', () => {
    expect(predict({ a: 3 }, { a: 1, b: 1 })).toBe(1);
    expect(predict({}, { a: 1 })).toBe(0);
  });
});

describe('gradePicks', () => {
  it('grades only elapsed, ungraded windows with readable signals', () => {
    const now = 10 * 24 * H;
    const picks = [pick('old', 0), pick('mid', now - 30 * H), pick('new', now - H)];
    const grades = gradePicks(picks, [], { a: 0.9 }, (p) => (p.id === 'old' ? undefined : win), now);
    expect(grades.map((g) => `${g.pickId}:${g.window}`)).toEqual(['mid:24h']);
    expect(grades[0]!.hit).toBe(true);
    const again = gradePicks(picks, grades, { a: 0.9 }, () => win, now);
    expect(again.map((g) => `${g.pickId}:${g.window}`).sort()).toEqual(['old:24h', 'old:7d']);
  });
});

describe('updateWeights', () => {
  it('raises weights on under-prediction, lowers on over-prediction, stays in [0,1]', () => {
    const now = 8 * 24 * H;
    const up = gradePicks([pick('p', 0)], [], { a: 0.1 }, () => win, now);
    expect(updateWeights({ a: 0.1 }, up).a!).toBeGreaterThan(0.1);
    const down = gradePicks([pick('p', 0)], [], { a: 0.9 }, () => lose, now);
    const w = updateWeights({ a: 0.9 }, down).a!;
    expect(w).toBeLessThan(0.9);
    expect(w).toBeGreaterThanOrEqual(0);
  });
});

describe('formatPickAccuracyLine', () => {
  it('reports per-window hits and mae', () => {
    expect(formatPickAccuracyLine([])).toBe('picks: no graded picks yet');
    const now = 8 * 24 * H;
    const g = gradePicks([pick('p', 0)], [], { a: 1 }, () => win, now);
    expect(formatPickAccuracyLine(g)).toBe('picks 24h 1/1 100% · 7d 1/1 100% · mae 0.00');
  });
});

describe('runPickGrader', () => {
  it('persists grades and weights, never double-grades, and returns the line', async () => {
    const now = 8 * 24 * H;
    const run = () => runPickGrader({
      home, now, picks: [pick('p', 0)], readSignals: () => win, defaultWeights: { a: 0.2 },
    });
    const first = await run();
    expect(first.newGrades).toHaveLength(2);
    const paths = pickGraderPaths(home);
    expect(readFileSync(paths.grades, 'utf8').trim().split('\n')).toHaveLength(2);
    expect(JSON.parse(readFileSync(paths.weights, 'utf8')).a).toBeGreaterThan(0.2);
    const second = await run();
    expect(second.newGrades).toHaveLength(0);
    expect(second.weights.a).toBe(first.weights.a);
    expect(second.line).toContain('24h 0/1');
  });
});

describe('runPickGrader eval gate', () => {
  const NOW = 8 * 24 * H;
  beforeEach(() => { vi.stubEnv('HOME', home); });
  afterEach(() => { vi.unstubAllEnvs(); });
  /** Seed one prior grade row into grades.jsonl — the held-out evidence the gate replays. */
  function seedGrade(gradesPath: string, grade: Partial<PickGrade> & { pickId: string; realized: number }) {
    const row: PickGrade = {
      pickId: grade.pickId, window: '7d', gradedAt: NOW - 1000,
      predicted: 0, realized: grade.realized, hit: true,
      features: grade.features ?? { a: 1 },
    };
    mkdirSync(join(gradesPath, '..'), { recursive: true });
    writeFileSync(gradesPath, `${JSON.stringify(row)}\n`, { flag: 'a' });
  }
  const evalGateLog = () => {
    const p = join(home, '.ashlr', 'learn', 'eval-gate.jsonl');
    return existsSync(p) ? readFileSync(p, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
  };

  it('skips the gate when no held-out grades exist and applies the update', async () => {
    const run = await runPickGrader({
      home, now: NOW, picks: [pick('p', 0)], readSignals: () => win, defaultWeights: { a: 0.2 },
    });
    expect(run.weightGate).toBe('skipped');
    expect(run.weights.a).toBeGreaterThan(0.2);
    expect(evalGateLog()).toHaveLength(0);
  });

  it('rejects a weight update that regresses a held-out grade', async () => {
    const paths = pickGraderPaths(home);
    // Prior grade: a realized loss on feature a. Baseline {a:0.1} predicts it well.
    seedGrade(paths.grades, { pickId: 'old', realized: 0, features: { a: 1 } });
    // New grades are wins on the same feature — SGD pushes the weight up,
    // which predicts the prior loss worse: a regression the gate must catch.
    const run = await runPickGrader({
      home, now: NOW, picks: [pick('p', 0)], readSignals: () => win, defaultWeights: { a: 0.1 },
    });
    expect(run.weightGate).toBe('rejected');
    expect(run.weights.a).toBe(0.1);
    // weights.json was never written — the prior (absent→default) weights stand.
    expect(existsSync(paths.weights)).toBe(false);
    // The gate's audit journal recorded the rejection.
    expect(evalGateLog().map((r) => r.status)).toContain('rejected');
  });

  it('promotes a weight update with no held-out regression', async () => {
    const paths = pickGraderPaths(home);
    // Prior grade: a realized win on feature a. Baseline {a:0.9} already predicts
    // it well; more wins push the weight toward 1 — closer, never a regression.
    seedGrade(paths.grades, { pickId: 'old', realized: 1, features: { a: 1 } });
    const run = await runPickGrader({
      home, now: NOW, picks: [pick('p', 0)], readSignals: () => win, defaultWeights: { a: 0.9 },
    });
    expect(run.weightGate).toBe('promoted');
    expect(run.weights.a).toBeGreaterThan(0.9);
    expect(JSON.parse(readFileSync(paths.weights, 'utf8')).a).toBeGreaterThan(0.9);
    expect(evalGateLog().map((r) => r.status)).toContain('promoted');
  });
});
