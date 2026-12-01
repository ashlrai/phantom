/**
 * Judge playbook producer — folds qualified judge-trace outcomes into
 * 'judge'-section ACE playbook deltas.
 *
 * ~/.ashlr/vision/playbook.jsonl is Phantom's M149 ACE
 * (Agentic Context Engineering) delta-curated lesson store. Its 'judge'
 * section renders into every judgeProposal system prompt as an
 * '=== ACCUMULATED JUDGE LESSONS ===' block (src/core/fleet/manager.ts)
 * whenever foundry.acePlaybook === true — but until now
 * addDelta('judge', ...) had no production caller, so the rendered
 * channel could never hold a single entry. vision-playbook-backlog's
 * judge-starved cell records that state; this module is the missing
 * producer.
 *
 * What a judge lesson is allowed to be
 * ─────────────────────────────────
 * Lessons are deterministic, count-free guidance distilled from the
 * judge-trace ledger's own verdict→outcome record — never model prose,
 * never per-proposal detail. A lesson exists only while its pattern is
 * material on qualified evidence:
 *
 *   ship-adverse   'ship' verdicts that later reverted or drew
 *                  near-term fix commits — the approval did not hold.
 *   ship-rejected  'ship' verdicts rejected before landing.
 *   review-merged  'review' verdicts that merged cleanly — held work
 *                  that was actually good.
 *   noise-merged   'noise' verdicts that merged cleanly.
 *   harmful-merged 'harmful' verdicts that merged without a revert.
 *
 * Every other verdict→outcome pair is agreement, not a lesson: a
 * 'ship' that merged validated the verdict, and a non-ship verdict
 * whose outcome stayed adverse validated the caution. Only discordant
 * pairs teach the judge anything.
 *
 * Evidence bar (the same honesty conventions the sibling folds apply):
 *  - Qualified outcomes only. isQualifiedJudgeOutcome is the
 *    calibration readers' own eligibility bar — a bare 'merged' label
 *    without released post-merge credit never counts, and adverse
 *    outcomes count only under their recorded basis. Unqualified or
 *    absent outcomes are invisible to the fold, never guessed.
 *  - One judgment per proposal. Re-judged proposals keep only the
 *    newest trace (outcomeAt ?? ts), the same selection the
 *    counterfactual replay applies.
 *  - Recurring means recorded across days: a pattern cell is material
 *    only at JUDGE_LESSON_MIN_COUNT discordant outcomes inside the
 *    window, spanning JUDGE_LESSON_MIN_DAYS distinct UTC days, and
 *    holding at least JUDGE_LESSON_MIN_SHARE of that verdict's
 *    qualified outcomes — one unlucky cluster never writes a lesson.
 *  - Engine-agnostic on purpose. The playbook renders one shared
 *    'judge' section into whichever judge model runs, so lessons pool
 *    across judgeEngine values; per-engine calibration stays with the
 *    kappa/dark-current reports that already measure it.
 *  - Degraded reads write nothing. A truncated, unsafe or incomplete
 *    trace read cannot prove a pattern, so syncJudgePlaybookLessons
 *    returns without touching the playbook — partial evidence never
 *    mints lessons.
 *
 * Write discipline:
 *  - Lesson texts are stable constants — addDelta's near-duplicate
 *    dedupe increments hits on each confirming sync instead of
 *    appending count variants, so a persisting pattern rises in
 *    renderPlaybook's hits*2 + recency ranking and fades only when the
 *    evidence window stops confirming it. curate('judge') then runs the
 *    store's own compaction, exactly as the strategist's strategy
 *    producer does.
 *  - syncJudgePlaybookLessons never throws: flag-off, degraded reads,
 *    empty evidence and playbook write failures all resolve to a
 *    result record, matching every sibling producer.
 */
import type { AshlrConfig } from '../types.js';
import {
  isQualifiedJudgeOutcome,
  readJudgeTracesDetailed,
  type JudgeTrace,
  type JudgeTracesReadResult,
} from './judge-trace.js';
import { addDelta, curate } from '../vision/playbook.js';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/**
 * Evidence window for lesson materiality. Anchored on each trace's
 * realized-evidence time (outcomeAt ?? ts) — the same anchor the
 * reader's sinceMs filter and the sibling judge-backlog fold apply.
 * Thirty days gives merged outcomes (which lag verdicts by the
 * post-merge credit quiet window) time to resolve while keeping the
 * fold on the judge's recent track record rather than all-time history.
 */
export const JUDGE_LESSON_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
/** Discordant outcomes one pattern needs inside the window. */
export const JUDGE_LESSON_MIN_COUNT = 3;
/** Distinct UTC days the discordant outcomes must span — recurring means recorded across days. */
export const JUDGE_LESSON_MIN_DAYS = 2;
/** Minimum share of the verdict's qualified outcomes the discordant cell must hold. */
export const JUDGE_LESSON_MIN_SHARE = 0.2;
/** Future-skew allowance on trace timestamps, same convention the reader tolerates. */
const JUDGE_LESSON_FUTURE_SKEW_MS = 60_000;

// ---------------------------------------------------------------------------
// Pattern fold
// ---------------------------------------------------------------------------

export type JudgeLessonPatternKey =
  | 'ship-adverse'
  | 'ship-rejected'
  | 'review-merged'
  | 'noise-merged'
  | 'harmful-merged';

export interface JudgeLessonPattern {
  key: JudgeLessonPatternKey;
  /** The judge verdict the discordant outcomes share. */
  verdict: JudgeTrace['verdict'];
  /** Qualified discordant outcomes counted inside the window. */
  count: number;
  /** Qualified outcomes carrying this verdict inside the window. */
  groupTotal: number;
  /** count / groupTotal. */
  share: number;
  /** Distinct UTC days the discordant outcomes landed on. */
  days: number;
  /** True when the cell meets every materiality bar. */
  material: boolean;
}

interface PatternCell {
  key: JudgeLessonPatternKey;
  verdict: JudgeTrace['verdict'];
  count: number;
  days: Set<string>;
}

const PATTERN_BY_CELL = new Map<string, JudgeLessonPatternKey>([
  ['ship|reverted|followed-up', 'ship-adverse'],
  ['ship|rejected', 'ship-rejected'],
  ['review|merged', 'review-merged'],
  ['noise|merged', 'noise-merged'],
  ['harmful|merged', 'harmful-merged'],
]);

const dayOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

/** The trace's realized-evidence time: outcomeAt when an outcome linked, else the verdict's own ts. */
function traceEventMs(trace: JudgeTrace): number | null {
  const ms = Date.parse(trace.outcomeAt ?? trace.ts);
  return Number.isFinite(ms) ? ms : null;
}

/** One judgment per proposal: the newest trace wins, same selection the counterfactual replay applies. */
function oneTracePerProposal(traces: readonly JudgeTrace[]): JudgeTrace[] {
  const selected = new Map<string, JudgeTrace>();
  for (const trace of traces) {
    const existing = selected.get(trace.proposalId);
    const traceMs = traceEventMs(trace) ?? Number.NEGATIVE_INFINITY;
    const existingMs = existing ? (traceEventMs(existing) ?? Number.NEGATIVE_INFINITY) : Number.NEGATIVE_INFINITY;
    if (!existing || traceMs > existingMs) selected.set(trace.proposalId, trace);
  }
  return [...selected.values()];
}

/**
 * Pure: fold materialized judge traces into verdict→outcome pattern
 * cells. Only isQualifiedJudgeOutcome rows count; traces outside the
 * window (on outcomeAt ?? ts), undated traces and agreement pairs
 * contribute nothing. Every discordant cell is returned with its
 * materiality verdict — callers filter on `material`.
 */
export function foldJudgeLessonPatterns(
  traces: readonly JudgeTrace[],
  nowMs: number,
  windowMs: number = JUDGE_LESSON_WINDOW_MS,
): JudgeLessonPattern[] {
  const since = nowMs - windowMs;
  const until = nowMs + JUDGE_LESSON_FUTURE_SKEW_MS;
  const cells = new Map<JudgeLessonPatternKey, PatternCell>();
  const groupTotals = new Map<JudgeTrace['verdict'], number>();
  for (const trace of oneTracePerProposal(traces)) {
    const eventMs = traceEventMs(trace);
    if (eventMs === null || eventMs < since || eventMs > until) continue;
    if (!isQualifiedJudgeOutcome(trace)) continue;
    const outcome = trace.outcome;
    groupTotals.set(trace.verdict, (groupTotals.get(trace.verdict) ?? 0) + 1);
    const adverse = outcome === 'reverted' || outcome === 'followed-up' ? 'reverted|followed-up' : outcome;
    const key = PATTERN_BY_CELL.get(`${trace.verdict}|${adverse}`);
    if (key === undefined) continue;
    let cell = cells.get(key);
    if (cell === undefined) {
      cell = { key, verdict: trace.verdict, count: 0, days: new Set<string>() };
      cells.set(key, cell);
    }
    cell.count += 1;
    cell.days.add(dayOf(eventMs));
  }
  return [...cells.values()].map((cell) => {
    const groupTotal = groupTotals.get(cell.verdict) ?? 0;
    const share = groupTotal > 0 ? cell.count / groupTotal : 0;
    const material =
      cell.count >= JUDGE_LESSON_MIN_COUNT &&
      cell.days.size >= JUDGE_LESSON_MIN_DAYS &&
      share >= JUDGE_LESSON_MIN_SHARE;
    return {
      key: cell.key,
      verdict: cell.verdict,
      count: cell.count,
      groupTotal,
      share,
      days: cell.days.size,
      material,
    };
  });
}

// ---------------------------------------------------------------------------
// Lesson texts — stable constants so addDelta dedupe accumulates hits
// ---------------------------------------------------------------------------

const LESSON_TEXT: Record<JudgeLessonPatternKey, string> = {
  'ship-adverse':
    "Calibration: 'ship' verdicts on this fleet have repeatedly resolved to merges that reverted or needed near-term fixes — a ship verdict commits the fleet to merge, so when correctness is borderline prefer 'review'.",
  'ship-rejected':
    "Calibration: 'ship' verdicts on this fleet have repeatedly been rejected before landing — re-check scope, provenance and repository conventions before shipping borderline diffs.",
  'review-merged':
    "Calibration: 'review' verdicts on this fleet have repeatedly merged cleanly — 'review' parks work for a human glance, so do not downgrade clearly-correct, well-scoped changes to review on suspicion alone.",
  'noise-merged':
    "Calibration: 'noise' verdicts on this fleet have repeatedly merged cleanly — 'noise' is for trivial or spam diffs; real improvements mislabeled noise never ship.",
  'harmful-merged':
    "Calibration: 'harmful' verdicts on this fleet have repeatedly merged without a revert — reserve 'harmful' for genuinely dangerous changes; speculative harm flags cost the fleet real work.",
};

// ---------------------------------------------------------------------------
// Public: syncJudgePlaybookLessons()
// ---------------------------------------------------------------------------

export interface JudgePlaybookSyncOptions {
  /** Daemon shutdown / phase deadline — checked before the trace read. */
  signal?: AbortSignal;
  /** Clock anchoring the evidence window (default: now, ms epoch). */
  nowMs?: number;
  /** Evidence window in ms (default JUDGE_LESSON_WINDOW_MS). */
  windowMs?: number;
  /** Injected ledger read (tests); skips the real read when set. */
  _readTracesFn?: (filter: { sinceMs?: number; outcomeOnly?: boolean }) => JudgeTracesReadResult;
  /** Injected playbook writers (tests); skip the real store when set. */
  _addDeltaFn?: (section: 'judge', text: string) => void;
  _curateFn?: (section: 'judge') => void;
}

export interface JudgePlaybookSyncResult {
  status: 'ok' | 'skipped' | 'degraded';
  reason?: string;
  /** Qualified outcome traces folded inside the window. */
  qualifiedOutcomes: number;
  /** Material discordant patterns found (the lessons eligible to write). */
  patterns: JudgeLessonPattern[];
  /** Lessons actually handed to addDelta this run. */
  wrote: number;
}

const EMPTY_RESULT = (status: JudgePlaybookSyncResult['status'], reason?: string): JudgePlaybookSyncResult => ({
  status,
  ...(reason !== undefined ? { reason } : {}),
  qualifiedOutcomes: 0,
  patterns: [],
  wrote: 0,
});

/**
 * Fold the judge-trace ledger's qualified verdict→outcome record into
 * 'judge'-section playbook lessons. Runs on the daemon's
 * self-improvement off-tick cadence; the foundry.acePlaybook gate is
 * the same `=== true` check every consumer (renderPlaybook call site,
 * strategist producer, vision-playbook-backlog) applies, so lessons are
 * only written while the rendered channel is live.
 *
 * Never throws.
 */
export function syncJudgePlaybookLessons(
  cfg: AshlrConfig,
  opts: JudgePlaybookSyncOptions = {},
): JudgePlaybookSyncResult {
  try {
    const acePlaybook = (cfg?.foundry as Record<string, unknown> | undefined)?.['acePlaybook'] === true;
    if (!acePlaybook) return EMPTY_RESULT('skipped', 'acePlaybook-off');
    if (opts.signal?.aborted) return EMPTY_RESULT('skipped', 'aborted');

    const nowMs = opts.nowMs ?? Date.now();
    const windowMs = opts.windowMs ?? JUDGE_LESSON_WINDOW_MS;
    const readTraces = opts._readTracesFn
      ?? ((filter: { sinceMs?: number; outcomeOnly?: boolean }) => readJudgeTracesDetailed(filter));
    const result = readTraces({ sinceMs: nowMs - windowMs, outcomeOnly: true });
    // A missing ledger is a clean empty source; 'degraded' or an
    // incomplete read means unsafe files, conflicting patches or bound
    // hits make the fold untrustworthy — both yield no writes rather
    // than guessing, the same bar judge-backlog applies.
    if (result.sourceState === 'degraded' || result.complete !== true) {
      return EMPTY_RESULT('degraded', 'trace-read-degraded');
    }
    if (result.sourceState !== 'healthy' || result.traces.length === 0) {
      return { ...EMPTY_RESULT('ok'), qualifiedOutcomes: 0 };
    }

    const qualified = result.traces.filter(isQualifiedJudgeOutcome);
    const patterns = foldJudgeLessonPatterns(qualified, nowMs, windowMs).filter((p) => p.material);
    if (patterns.length === 0) {
      return { ...EMPTY_RESULT('ok'), qualifiedOutcomes: qualified.length };
    }

    const writeDelta = opts._addDeltaFn ?? ((section: 'judge', text: string) => addDelta(section, text));
    const runCurate = opts._curateFn ?? ((section: 'judge') => curate(section));
    for (const pattern of patterns) {
      writeDelta('judge', LESSON_TEXT[pattern.key]);
    }
    runCurate('judge');
    return {
      status: 'ok',
      qualifiedOutcomes: qualified.length,
      patterns,
      wrote: patterns.length,
    };
  } catch {
    return EMPTY_RESULT('degraded', 'sync-failed');
  }
}
