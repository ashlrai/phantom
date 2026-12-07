/**
 * Judge-verdict outcome distillation → ACE judge playbook lessons.
 *
 * renderPlaybook('judge') feeds the fleet manager's JUDGE_SYSTEM an
 * '=== ACCUMULATED JUDGE LESSONS ===' block whenever foundry.acePlaybook is
 * on, but addDelta('judge', ...) had no production caller: judge-verdict
 * outcomes (judge-trace.ts's outcome patches — merged, reverted, rejected,
 * followed-up) were recorded and calibrated by judge-calibration.ts yet never
 * distilled back into the playbook the judge reads. The channel rendered an
 * empty block on every verdict — the judge-starved state
 * vision-playbook-backlog.ts detects.
 *
 * distillJudgeLessons closes that producer gap: it folds the judge-trace
 * store's qualified verdict→outcome pairs into a small set of stable judge
 * lessons and appends them with addDelta('judge', ...), then curates the
 * section. It runs on the daemon's self-improvement off-tick cadence, gated
 * on the same foundry.acePlaybook flag that gates the render — lessons are
 * only written where a reader exists, so the store never becomes the
 * write-only dead channel the unread-store cell names.
 *
 * Honesty rules, same as every sibling fold:
 *   - Only qualified outcomes count. isQualifiedJudgeOutcome is the same
 *     bar judge-calibration applies: an unqualified 'merged' label (no
 *     realized-merge witness) is never success evidence, and adverse
 *     outcomes keep their recorded basis. Traces without a resolved outcome
 *     are still in flight and contribute nothing.
 *   - A lesson fires only on a systematic pattern, not a stray miss: a
 *     verdict class needs JUDGE_LESSON_MIN_QUALIFIED resolved outcomes in
 *     the window, JUDGE_LESSON_MIN_SURPRISE of them landing on the
 *     surprising outcome set, and surprises at JUDGE_LESSON_MIN_SHARE or
 *     more of the class. Below that the verdict's record is ordinary
 *     iteration and no lesson is claimed.
 *   - Surprise is defined per verdict, never guessed across classes:
 *       ship    — 'reverted' or 'rejected': endorsed work did not durably
 *                 merge (a followed-up merge still held, so it is not a
 *                 surprise; 'review' has no dominant surprise direction
 *                 and is never folded).
 *       noise / harmful — 'merged' or 'followed-up': dismissed work shipped
 *                 anyway. 'reverted' after a dismissive verdict is not a
 *                 surprise — the work did not hold, so the dismissal was
 *                 not clearly wrong.
 *   - Lesson text is stable per verdict class. Volatile counts stay out of
 *     the text so addDelta's near-identical dedupe reinforces a recurring
 *     pattern through hits instead of appending a near-duplicate every
 *     sweep; the observed counts are returned in the result for
 *     observability, never asserted inside the lesson.
 *   - Bounded and best-effort. The trace read is the same bounded,
 *     source-quality-checked readJudgeTracesDetailed every sibling uses; a
 *     missing or degraded source yields no lessons rather than rates over
 *     partial evidence. At most JUDGE_LESSON_MAX drafts are written per
 *     call, addDelta/curate never throw, and the whole fold is wrapped so a
 *     store problem degrades to an empty result, never a raised tick.
 */
import {
  isQualifiedJudgeOutcome,
  readJudgeTracesDetailed,
  type JudgeTrace,
} from '../fleet/judge-trace.js';
import { addDelta, curate } from './playbook.js';

/** Evidence window: resolved verdict→outcome pairs older than this are stale calibration. */
export const JUDGE_LESSON_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
/** Resolved outcomes a verdict class needs in-window before its surprise rate means anything. */
export const JUDGE_LESSON_MIN_QUALIFIED = 8;
/** Surprising outcomes a verdict class needs in-window before recurrence is claimed. */
export const JUDGE_LESSON_MIN_SURPRISE = 4;
/** Surprises must be at least this share of the class's resolved outcomes — a systematic misprediction, not noise. */
export const JUDGE_LESSON_MIN_SHARE = 0.5;
/** Distinct judge lessons one call may append; the verdict vocabulary bounds this naturally. */
export const JUDGE_LESSON_MAX = 4;
/** Future-skew allowance on trace timestamps, same convention the sibling folds tolerate. */
const JUDGE_LESSON_FUTURE_SKEW_MS = 60_000;

/**
 * The realized outcomes that count as a surprise for each verdict — the
 * verdict's promise the outcome broke. 'review' maps to an empty set: a
 * punted verdict has no dominant surprise direction, so it is never folded.
 */
const SURPRISE_OUTCOMES: Readonly<Record<JudgeTrace['verdict'], ReadonlySet<string>>> = {
  ship: new Set(['reverted', 'rejected']),
  review: new Set(),
  noise: new Set(['merged', 'followed-up']),
  harmful: new Set(['merged', 'followed-up']),
};

/** Stable lesson text per verdict class — identical on every qualifying sweep so hits reinforce. */
const LESSON_TEXT: Readonly<Record<JudgeTrace['verdict'], string>> = {
  ship:
    "Judge lesson — durability: 'ship' verdicts have repeatedly ended reverted or rejected. " +
    'Endorsed proposals are not durably merging; weigh revert risk (missing tests, no rollback path, wide blast radius) more heavily before shipping.',
  review: '',
  noise:
    "Judge lesson — recall: 'noise' verdicts have repeatedly merged anyway. " +
    'Dismissed proposals are shipping; do not discard borderline proposals on surface signals — check for real substance first.',
  harmful:
    "Judge lesson — recall: 'harmful' verdicts have repeatedly merged anyway. " +
    "Flagged proposals are shipping; re-verify 'harmful' calls against concrete defect evidence before discarding.",
};

export interface JudgeLessonDraft {
  verdict: JudgeTrace['verdict'];
  /** Resolved outcomes in-window that landed on the verdict's surprise set. */
  surprised: number;
  /** Resolved (qualified) outcomes in-window for the verdict class. */
  qualified: number;
  /** surprised / qualified. */
  share: number;
  /** The stable lesson text addDelta appends verbatim. */
  text: string;
}

export interface JudgeLessonDraftOptions {
  nowMs?: number;
  windowMs?: number;
  minQualified?: number;
  minSurprise?: number;
  minShare?: number;
  maxLessons?: number;
}

/**
 * Pure: fold qualified judge traces into the judge-lesson drafts their
 * verdict→outcome record justifies. Only traces whose outcome resolved
 * inside the window (outcomeAt, else ts) and whose outcome is qualified
 * count; every other row is in-flight or unqualified evidence and stays
 * unfolded. A verdict drafts only when its surprise count and share clear
 * the systematic-misprediction bars; drafts sort strongest-first and cap at
 * maxLessons.
 */
export function judgeLessonDrafts(
  traces: readonly JudgeTrace[],
  opts: JudgeLessonDraftOptions = {},
): JudgeLessonDraft[] {
  const nowMs = opts.nowMs ?? Date.now();
  const windowMs = opts.windowMs ?? JUDGE_LESSON_WINDOW_MS;
  const windowStart = nowMs - windowMs;
  const minQualified = opts.minQualified ?? JUDGE_LESSON_MIN_QUALIFIED;
  const minSurprise = opts.minSurprise ?? JUDGE_LESSON_MIN_SURPRISE;
  const minShare = opts.minShare ?? JUDGE_LESSON_MIN_SHARE;
  const maxLessons = Math.max(0, opts.maxLessons ?? JUDGE_LESSON_MAX);

  const byVerdict = new Map<JudgeTrace['verdict'], { qualified: number; surprised: number }>();
  for (const trace of traces) {
    if (!isQualifiedJudgeOutcome(trace)) continue;
    const surpriseSet = SURPRISE_OUTCOMES[trace.verdict];
    if (surpriseSet.size === 0) continue;
    const resolvedMs = Date.parse(trace.outcomeAt ?? trace.ts);
    if (!Number.isFinite(resolvedMs) || resolvedMs < windowStart || resolvedMs > nowMs + JUDGE_LESSON_FUTURE_SKEW_MS) continue;
    const cell = byVerdict.get(trace.verdict) ?? { qualified: 0, surprised: 0 };
    cell.qualified += 1;
    if (surpriseSet.has(trace.outcome!)) cell.surprised += 1;
    byVerdict.set(trace.verdict, cell);
  }

  const drafts: JudgeLessonDraft[] = [];
  for (const [verdict, cell] of byVerdict) {
    if (cell.qualified < minQualified || cell.surprised < minSurprise) continue;
    const share = cell.surprised / cell.qualified;
    if (share < minShare) continue;
    const text = LESSON_TEXT[verdict];
    if (!text) continue;
    drafts.push({ verdict, surprised: cell.surprised, qualified: cell.qualified, share, text });
  }
  drafts.sort((a, b) => b.share - a.share || b.surprised - a.surprised || a.verdict.localeCompare(b.verdict));
  return drafts.slice(0, maxLessons);
}

export interface DistillJudgeLessonsOptions extends JudgeLessonDraftOptions {
  /**
   * Injected trace source (tests); skips the judge-trace store read when
   * set. Production callers leave it unset so the bounded detailed read —
   * with its source-quality verdict — supplies the evidence.
   */
  traces?: readonly JudgeTrace[];
  /** Injected lesson append (tests); defaults to playbook.addDelta. */
  writeDelta?: (section: 'judge', text: string) => void;
  /** Injected section curate (tests); defaults to playbook.curate. */
  curateSection?: (section: 'judge') => void;
  /** Cooperative cancellation checked before each write; the off-tick job passes its signal. */
  signal?: AbortSignal;
}

export interface DistillJudgeLessonsResult {
  /** Qualified in-window verdict→outcome pairs the fold saw. */
  resolved: number;
  /** Verdict classes whose surprise record cleared the bars. */
  drafts: JudgeLessonDraft[];
  /** Lessons actually appended this call (dedup hits inside addDelta are invisible here). */
  written: number;
  /** Why nothing was written, when applicable — 'missing-source', 'degraded-source', 'no-drafts', or absent on writes. */
  skipped?: 'missing-source' | 'degraded-source' | 'no-drafts' | 'cancelled';
}

/**
 * Read the judge-trace store's resolved verdict→outcome pairs, draft the
 * lessons they justify and append them to the judge playbook section, then
 * curate it. Never throws: a missing store is the first-run state, a
 * degraded/incomplete read withholds every lesson (rates over partial
 * evidence would be guesses), and each addDelta/curate is already
 * best-effort. Returns the fold's counts for the caller's log.
 */
export function distillJudgeLessons(opts: DistillJudgeLessonsOptions = {}): DistillJudgeLessonsResult {
  try {
    let traces: readonly JudgeTrace[];
    if (opts.traces !== undefined) {
      traces = opts.traces;
    } else {
      const read = readJudgeTracesDetailed({
        sinceMs: (opts.nowMs ?? Date.now()) - (opts.windowMs ?? JUDGE_LESSON_WINDOW_MS),
        outcomeOnly: true,
      });
      if (read.sourceState === 'missing') return { resolved: 0, drafts: [], written: 0, skipped: 'missing-source' };
      if (!read.complete) return { resolved: 0, drafts: [], written: 0, skipped: 'degraded-source' };
      traces = read.traces;
    }

    const drafts = judgeLessonDrafts(traces, opts);
    if (drafts.length === 0) {
      return { resolved: traces.filter(isQualifiedJudgeOutcome).length, drafts: [], written: 0, skipped: 'no-drafts' };
    }

    const writeDelta = opts.writeDelta ?? ((section: 'judge', text: string) => addDelta(section, text));
    const curateSection = opts.curateSection ?? ((section: 'judge') => curate(section));
    let written = 0;
    for (const draft of drafts) {
      if (opts.signal?.aborted) return { resolved: traces.filter(isQualifiedJudgeOutcome).length, drafts, written, skipped: 'cancelled' };
      writeDelta('judge', draft.text);
      written += 1;
    }
    if (written > 0) curateSection('judge');
    return { resolved: traces.filter(isQualifiedJudgeOutcome).length, drafts, written };
  } catch {
    return { resolved: 0, drafts: [], written: 0, skipped: 'degraded-source' };
  }
}
