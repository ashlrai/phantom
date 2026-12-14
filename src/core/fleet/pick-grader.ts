/**
 * pick-grader.ts — grades each ranker pick 24h and 7d after it was made
 * against the signals it realized (merged, used, stars, installs), nudges the
 * ranker's feature weights toward what happened, and renders pick accuracy
 * for the daily line.
 *
 * The ranker is linear: predicted = clamp01(sum(weight[f] * feature[f])).
 * Realized is a fixed blend of the four signals in [0, 1]. A grade is a "hit"
 * when predicted and realized fall on the same side of 0.5. The weight step
 * is one SGD pass on squared error; the 24h grade moves weights at half the
 * 7d rate because early signals are noisy. Each (pick, window) is graded at
 * most once, so re-running a tick never double-counts.
 *
 * The weights.json write is an authorized learning change, so it is gated:
 * once held-out prior grades exist, the SGD-updated weights must survive
 * promoteWithEval's paired replay — candidate vs baseline on every held-out
 * grade, rejecting on any regression — before they replace the file, and the
 * apply compares the file's content revision so a concurrent write is never
 * clobbered. Grades themselves are facts and always append; only the weight
 * update is gated. With no held-out grades there is nothing to regress on,
 * so the first update applies ungated exactly as before.
 *
 * Pure functions plus one small file-backed runner; all paths are injected.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { promoteWithEval, type EvalCandidate } from '../learn/eval-gate.js';
import { closeFrictionItems } from './friction-ledger.js';

export type GradeWindow = '24h' | '7d';
export const GRADE_WINDOWS: Record<GradeWindow, number> = {
  '24h': 24 * 3_600_000,
  '7d': 7 * 24 * 3_600_000,
};
const RATE: Record<GradeWindow, number> = { '24h': 0.05, '7d': 0.1 };

export interface PickRecord {
  id: string;
  pickedAt: number;
  /** Ranker features, each in [0, 1]. */
  features: Record<string, number>;
  frictionId?: string;
}
export interface PickSignals {
  merged: boolean;
  used: boolean;
  /**
   * Realized star count; null when the pick stream has no star channel at
   * all (a queue-job pick never accrues GitHub stars). Null is unmeasured,
   * never zero: realizedScore drops the component and renormalizes the rest.
   */
  stars: number | null;
  /** Realized install count; null stays unmeasured the same way. */
  installs: number | null;
}
export interface PickGrade {
  pickId: string;
  window: GradeWindow;
  gradedAt: number;
  predicted: number;
  realized: number;
  hit: boolean;
  features: Record<string, number>;
}
export type Weights = Record<string, number>;

const clamp01 = (n: number): number => (Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0);
const finite = (n: number): number => (Number.isFinite(n) && n > 0 ? n : 0);

export function predict(weights: Weights, features: Record<string, number>): number {
  let sum = 0;
  for (const [name, value] of Object.entries(features)) sum += (weights[name] ?? 0) * clamp01(value);
  return clamp01(sum);
}

/**
 * Blend merged/used/stars/installs into [0, 1]; stars and installs saturate.
 * A null stars/installs is unmeasured rather than zero: its weight leaves
 * the blend and the measured components renormalize, so a pick stream with
 * no adoption channel is scored on what it actually recorded.
 */
export function realizedScore(s: PickSignals): number {
  let weighted = 0.4 * Number(s.merged) + 0.3 * Number(s.used);
  let mass = 0.7;
  if (s.stars !== null) {
    weighted += 0.15 * clamp01(Math.log1p(finite(s.stars)) / Math.log1p(100));
    mass += 0.15;
  }
  if (s.installs !== null) {
    weighted += 0.15 * clamp01(Math.log1p(finite(s.installs)) / Math.log1p(100));
    mass += 0.15;
  }
  return clamp01(weighted / mass);
}

/**
 * Grade every pick whose window has elapsed, is not yet graded, and whose
 * signals are readable. `readSignals` returning undefined defers the grade
 * to a later run rather than scoring missing data as zero.
 */
export function gradePicks(
  picks: readonly PickRecord[],
  already: readonly PickGrade[],
  weights: Weights,
  readSignals: (pick: PickRecord, window: GradeWindow) => PickSignals | undefined,
  now: number,
): PickGrade[] {
  const done = new Set(already.map((g) => `${g.pickId}:${g.window}`));
  const out: PickGrade[] = [];
  for (const pick of picks) {
    for (const window of Object.keys(GRADE_WINDOWS) as GradeWindow[]) {
      if (now - pick.pickedAt < GRADE_WINDOWS[window] || done.has(`${pick.id}:${window}`)) continue;
      const signals = readSignals(pick, window);
      if (!signals) continue;
      const predicted = predict(weights, pick.features);
      const realized = realizedScore(signals);
      out.push({
        pickId: pick.id, window, gradedAt: now, predicted, realized,
        hit: predicted >= 0.5 === realized >= 0.5, features: pick.features,
      });
    }
  }
  return out;
}

/** One SGD pass over the new grades; weights stay in [0, 1]. Returns a copy. */
export function updateWeights(weights: Weights, grades: readonly PickGrade[]): Weights {
  const next = { ...weights };
  for (const g of grades) {
    const err = g.realized - predict(next, g.features);
    for (const [name, value] of Object.entries(g.features)) {
      next[name] = clamp01((next[name] ?? 0) + RATE[g.window] * err * clamp01(value));
    }
  }
  return next;
}

/** Daily-line fragment, e.g. `picks 24h 7/10 70% · 7d 3/5 60% · mae 0.21`. */
export function formatPickAccuracyLine(grades: readonly PickGrade[]): string {
  if (grades.length === 0) return 'picks: no graded picks yet';
  const parts = (Object.keys(GRADE_WINDOWS) as GradeWindow[]).flatMap((w) => {
    const rows = grades.filter((g) => g.window === w);
    if (rows.length === 0) return [];
    const hits = rows.filter((g) => g.hit).length;
    return [`${w} ${hits}/${rows.length} ${Math.round((hits / rows.length) * 100)}%`];
  });
  const mae = grades.reduce((a, g) => a + Math.abs(g.predicted - g.realized), 0) / grades.length;
  return `picks ${parts.join(' · ')} · mae ${mae.toFixed(2)}`;
}

export const pickGraderPaths = (home: string) => {
  const dir = join(home, '.ashlr', 'picks');
  return { dir, grades: join(dir, 'grades.jsonl'), weights: join(dir, 'weights.json') };
};

function readJson<T>(path: string, fallback: T): T {
  try { return JSON.parse(readFileSync(path, 'utf8')) as T; } catch { return fallback; }
}

export function readGrades(path: string): PickGrade[] {
  let text = '';
  try { text = readFileSync(path, 'utf8'); } catch { return []; }
  const rows: PickGrade[] = [];
  for (const line of text.split('\n')) {
    try {
      const g = JSON.parse(line) as PickGrade;
      if (g && typeof g.pickId === 'string' && g.window in GRADE_WINDOWS) rows.push(g);
    } catch { /* skip blank or torn line */ }
  }
  return rows;
}

export interface PickGraderRun {
  newGrades: PickGrade[];
  weights: Weights;
  line: string;
  /** Ledger ids this run closed (empty unless opts.frictionPath set). */
  frictionClosed: string[];
  /**
   * The eval-gate verdict for this run's weight update, when the gate ran:
   * 'promoted' wrote the SGD-updated weights, 'rejected' kept the prior file,
   * 'skipped' means there was no held-out evidence to gate against. Absent
   * when no update was attempted (no new grades).
   */
  weightGate?: 'promoted' | 'rejected' | 'skipped';
}

/** Content revision of weights.json — the baseRevision eval-gate's apply checks atomically. */
function weightsFileRevision(weightsPath: string): string {
  try {
    return createHash('sha256').update(readFileSync(weightsPath, 'utf8')).digest('hex');
  } catch {
    return 'absent';
  }
}

/** Held-out grades the gate replays: recent prior grades this SGD pass did not train on. */
const HOLDOUT_WINDOW_MS = GRADE_WINDOWS['7d'];
const HOLDOUT_MAX = 100;
function holdoutGrades(prior: readonly PickGrade[], now: number): PickGrade[] {
  return prior.filter((g) => g.gradedAt >= now - HOLDOUT_WINDOW_MS).slice(-HOLDOUT_MAX);
}

/** One held-out grade as an eval-gate task: the features it recorded and the realized score it earned. */
interface WeightEvalInput {
  features: Record<string, number>;
  realized: number;
}

/**
 * Persist the SGD-updated weights only when promoteWithEval's paired replay
 * finds no regression on the held-out prior grades. The apply re-reads the
 * file's content revision so a concurrent writer between the read and the
 * gate is never clobbered — a stale baseRevision refuses the write. Returns
 * the weights actually left in weights.json (the update on 'promoted', the
 * prior weights otherwise). Never throws: a gate/audit failure fails closed
 * and keeps the prior weights rather than persisting an unverifiable change.
 */
async function persistGatedWeights(opts: {
  weightsPath: string;
  baseline: Weights;
  updated: Weights;
  holdout: readonly PickGrade[];
  now: number;
}): Promise<{ weights: Weights; verdict: 'promoted' | 'rejected' | 'skipped' }> {
  const { weightsPath, baseline, updated, holdout, now } = opts;
  if (holdout.length === 0) {
    // No held-out evidence: nothing to regress on, apply as before.
    const tmp = `${weightsPath}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(updated), { mode: 0o600 });
    renameSync(tmp, weightsPath);
    return { weights: updated, verdict: 'skipped' };
  }
  const candidate: EvalCandidate<Weights> = {
    id: `pick-weights-${now}`,
    kind: 'prior',
    baseRevision: weightsFileRevision(weightsPath),
    value: updated,
  };
  try {
    const decision = await promoteWithEval<Weights, WeightEvalInput>({
      candidate,
      baseline,
      tasks: holdout.map((g) => ({ id: `${g.pickId}:${g.window}`, input: { features: g.features, realized: g.realized } })),
      replay: (task, value) => 1 - Math.abs(predict(value, task.input.features) - task.input.realized),
      apply: (c) => {
        if (weightsFileRevision(weightsPath) !== c.baseRevision) return false;
        const tmp = `${weightsPath}.${process.pid}.tmp`;
        writeFileSync(tmp, JSON.stringify(c.value), { mode: 0o600 });
        renameSync(tmp, weightsPath);
        return true;
      },
    });
    return decision.status === 'promoted'
      ? { weights: updated, verdict: 'promoted' }
      : { weights: baseline, verdict: 'rejected' };
  } catch {
    // The gate's audit journal or apply failed — fail closed, keep prior weights.
    return { weights: baseline, verdict: 'rejected' };
  }
}

/** Grade due picks, persist grades + gated weights, return the daily-line text. */
export async function runPickGrader(opts: {
  home: string;
  picks: readonly PickRecord[];
  readSignals: (pick: PickRecord, window: GradeWindow) => PickSignals | undefined;
  now: number;
  /** Starting weights when none are saved yet. */
  defaultWeights?: Weights;
  /** Friction-ledger close rule (RQ-FRICTION-3): only a linked pick's 7d grade
   *  with realized >= 0.5 closes its item — never the 24h grade or a miss. */
  frictionPath?: string;
}): Promise<PickGraderRun> {
  const paths = pickGraderPaths(opts.home);
  const prior = readGrades(paths.grades);
  const weights = readJson<Weights>(paths.weights, opts.defaultWeights ?? {});
  const newGrades = gradePicks(opts.picks, prior, weights, opts.readSignals, opts.now);
  const updated = updateWeights(weights, newGrades);
  let persisted = weights;
  let weightGate: PickGraderRun['weightGate'];
  if (newGrades.length > 0) {
    mkdirSync(paths.dir, { recursive: true, mode: 0o700 });
    appendFileSync(paths.grades, newGrades.map((g) => JSON.stringify(g)).join('\n') + '\n', { mode: 0o600 });
    const gated = await persistGatedWeights({
      weightsPath: paths.weights,
      baseline: weights,
      updated,
      holdout: holdoutGrades(prior, opts.now),
      now: opts.now,
    });
    persisted = gated.weights;
    weightGate = gated.verdict;
  }
  let frictionClosed: string[] = [];
  if (opts.frictionPath !== undefined && newGrades.length > 0) {
    const byId = new Map(opts.picks.map((p) => [p.id, p]));
    const closable = newGrades.filter((g) => g.window === '7d' && g.realized >= 0.5)
      .map((g) => byId.get(g.pickId)?.frictionId).filter((id): id is string => typeof id === 'string');
    try {
      frictionClosed = closeFrictionItems(opts.frictionPath, closable, new Date(opts.now).toISOString(), 'grader-7d');
    } catch { /* a ledger write failure never undoes the grade */ }
  }
  const cutoff = opts.now - GRADE_WINDOWS['7d'];
  const recent = [...prior, ...newGrades].filter((g) => g.gradedAt >= cutoff);
  return { newGrades, weights: persisted, line: formatPickAccuracyLine(recent), frictionClosed, weightGate };
}
