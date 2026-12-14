/**
 * judge-playbook-sync.ts — the producer for the ACE judge playbook channel.
 *
 * ~/.ashlr/vision/playbook.jsonl is Phantom's M149 ACE
 * (Agentic Context Engineering) delta-curated lesson store. Its 'judge'
 * section feeds renderPlaybook('judge', 300) inside the fleet manager's
 * JUDGE_SYSTEM rubric (src/core/fleet/manager.ts) — but only when
 * foundry.acePlaybook === true — yet until now addDelta('judge', ...)
 * appeared only in tests: the rendered channel had no producer, a state
 * the vision-playbook backlog feed records as 'judge-starved'. This
 * module closes that gap the same way the strategy side learns: fold the
 * judge-trace ledger's own qualified verdict↔outcome record into durable
 * lessons on the daemon's self-improvement cadence.
 *
 * THE RULES, mirroring the judge-backlog feed's evidence bar
 * (src/core/improve/judge-backlog.ts):
 *   - QUALIFIED OUTCOMES ONLY. A trace counts toward lesson evidence only
 *     when isQualifiedJudgeOutcome admits its outcome — the same
 *     eligibility bar judge-health and the backlog feed apply. A 'merged'
 *     label counts only with released post-merge credit (impossible
 *     while POST_MERGE_CREDIT_OPERATIONAL_RELEASE is off, so held-work
 *     counts honestly read zero today); unqualified or absent outcomes
 *     are unknown, never guessed.
 *   - THE WINDOW ANCHORS ON REALIZED-EVIDENCE TIME. outcomeAt when an
 *     outcome linked, else ts — so a verdict judged weeks ago whose
 *     proposal was rejected this week still counts, while an old resolved
 *     outcome does not. JUDGE_PLAYBOOK_WINDOW_MS is wider than the
 *     backlog's 7-day cell because playbook lessons are durable guidance,
 *     not a weekly recurrence alarm; the recurrence bars still apply.
 *   - RECURRING MEANS RECORDED ACROSS DAYS. The lesson emits only when
 *     adverse ship outcomes reach JUDGE_SHIP_ADVERSE_MIN across
 *     JUDGE_MIN_DAYS distinct UTC days AND outnumber the held merges —
 *     one unlucky verdict never becomes permanent judge guidance, and a
 *     'ship' record that mostly holds teaches nothing.
 *   - ONLY 'ship' VERDICTS TEACH. review/noise/harmful verdicts never
 *     approve work, so their qualified outcomes record validated caution
 *     — context, never a lesson. There is no second lesson type: the
 *     fold does not invent patterns the ledger cannot prove.
 *   - PER-ENGINE ATTRIBUTION. Lessons name the judgeEngine the evidence
 *     belongs to — engine ids are ledger metadata, scrubbed and capped
 *     before they enter prompt-bound text.
 *   - FAIL-CLOSED READS. Only a healthy, complete readJudgeTracesDetailed
 *     result produces lessons; 'missing' is a clean empty ledger and
 *     'degraded'/incomplete reads yield no writes rather than folding
 *     partial evidence into permanent guidance.
 *   - FLAG-GATED LIKE ITS ONLY READER. The sync refuses to run unless
 *     foundry.acePlaybook === true (the same cast every consumer makes),
 *     so lessons never accumulate into a channel nothing renders — the
 *     'unread-store' failure the vetoPlaybook path already exhibits. The
 *     daemon additionally gates the off-tick launch on the same flag.
 *   - BEST-EFFORT AND BOUNDED. Lesson text carries counts, the engine id
 *     and verdict labels only — never proposal content. addDelta's
 *     near-duplicate dedupe bumps hits on a re-derived lesson instead of
 *     appending variants, curate('judge') keeps the section's
 *     stale/low-hit hygiene, and the job never throws.
 */
import { loadConfigReadOnly } from '../config.js';
import { scrubSecrets } from '../util/scrub.js';
import { addDelta, curate } from '../vision/playbook.js';
import { JUDGE_MIN_DAYS, JUDGE_SHIP_ADVERSE_MIN } from '../improve/judge-backlog.js';
import {
  isQualifiedJudgeOutcome,
  readJudgeTracesDetailed,
  type JudgeTrace,
  type JudgeTracesReadResult,
} from './judge-trace.js';

/**
 * Evidence window: 30 days. Playbook lessons are durable guidance — the
 * backlog's 7-day cell alarms on this week's recurrence; the playbook
 * needs a wider window before a pattern is worth teaching permanently.
 * The recurrence bars (JUDGE_SHIP_ADVERSE_MIN across JUDGE_MIN_DAYS) are
 * unchanged, so a wider window cannot lower the evidence bar.
 */
export const JUDGE_PLAYBOOK_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
/** Lessons one pass may append; the 300-token render budget fits only a few anyway. */
export const JUDGE_PLAYBOOK_MAX_LESSONS = 6;
/** Future-skew allowance on trace timestamps, same as the reader tolerates. */
const JUDGE_PLAYBOOK_FUTURE_SKEW_MS = 60_000;
/** Ledger-recorded engine ids are unbounded text; flatten, scrub and cap before prompt use. */
const MAX_ENGINE_CHARS = 96;

// ---------------------------------------------------------------------------
// Fold — per-engine qualified verdict↔outcome evidence inside the window
// ---------------------------------------------------------------------------

/** Per-engine in-window evidence before the recurring bars apply. */
export interface JudgePlaybookEngineEvidence {
  /** Raw trimmed judgeEngine label as recorded (unbounded text — sanitize before display). */
  engine: string;
  /** In-window materialized traces for the engine (outcome linked or not). */
  traces: number;
  /** Traces carrying a qualified realized outcome. */
  resolved: number;
  /** Qualified 'ship' verdicts with a realized outcome. */
  shipResolved: number;
  /** Qualified released-credit 'merged' ship outcomes — held work. */
  shipHeld: number;
  /** 'ship' verdicts whose realized outcome was 'reverted'. */
  shipReverted: number;
  /** 'ship' verdicts whose realized outcome was 'followed-up'. */
  shipFollowedUp: number;
  /** 'ship' verdicts whose realized outcome was 'rejected'. */
  shipRejected: number;
  /** Qualified outcomes on review/noise/harmful verdicts — context only. */
  nonShipResolved: number;
  /** Distinct UTC days the adverse ship outcomes landed on. */
  adverseDays: number;
}

interface MutableEngineEvidence {
  engine: string;
  traces: number;
  resolved: number;
  shipResolved: number;
  shipHeld: number;
  shipReverted: number;
  shipFollowedUp: number;
  shipRejected: number;
  nonShipResolved: number;
  adverseDays: Set<string>;
}

const emptyEngineEvidence = (engine: string): MutableEngineEvidence => ({
  engine, traces: 0, resolved: 0, shipResolved: 0, shipHeld: 0,
  shipReverted: 0, shipFollowedUp: 0, shipRejected: 0, nonShipResolved: 0,
  adverseDays: new Set(),
});

/** The trace's realized-evidence time: outcomeAt when an outcome linked, else ts — the reader's own anchor. */
function traceEventMs(trace: JudgeTrace): number | null {
  const ms = Date.parse(trace.outcomeAt ?? trace.ts);
  return Number.isFinite(ms) ? ms : null;
}

const dayOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

/**
 * Pure: fold materialized traces into per-engine verdict/outcome
 * evidence. Traces outside the window (on outcomeAt ?? ts), undated
 * traces and traces with no engine label contribute nothing; only
 * isQualifiedJudgeOutcome rows enter the outcome tallies — unqualified
 * or absent outcomes never guess. Sorted by adverse evidence, strongest
 * first, engine name as the deterministic tiebreak.
 */
export function foldJudgePlaybookEvidence(
  traces: readonly JudgeTrace[],
  opts: { nowMs?: number; windowMs?: number } = {},
): JudgePlaybookEngineEvidence[] {
  const nowMs = opts.nowMs ?? Date.now();
  const windowMs = opts.windowMs ?? JUDGE_PLAYBOOK_WINDOW_MS;
  const since = nowMs - windowMs;
  const until = nowMs + JUDGE_PLAYBOOK_FUTURE_SKEW_MS;
  const byEngine = new Map<string, MutableEngineEvidence>();

  for (const trace of traces) {
    const eventMs = traceEventMs(trace);
    if (eventMs === null || eventMs < since || eventMs > until) continue;
    const engine = typeof trace.judgeEngine === 'string' ? trace.judgeEngine.trim() : '';
    if (engine === '') continue;
    let cell = byEngine.get(engine);
    if (cell === undefined) {
      cell = emptyEngineEvidence(engine);
      byEngine.set(engine, cell);
    }
    cell.traces += 1;
    if (!isQualifiedJudgeOutcome(trace)) continue;
    cell.resolved += 1;
    const outcome = trace.outcome;
    if (trace.verdict === 'ship') {
      cell.shipResolved += 1;
      if (outcome === 'merged') {
        cell.shipHeld += 1;
        continue;
      }
      // Every other qualified outcome on a ship verdict means the
      // approval did not hold: 'rejected' never landed, 'reverted' and
      // 'followed-up' landed and then needed repair.
      if (outcome === 'reverted') cell.shipReverted += 1;
      else if (outcome === 'followed-up') cell.shipFollowedUp += 1;
      else cell.shipRejected += 1;
      cell.adverseDays.add(dayOf(eventMs));
    } else {
      cell.nonShipResolved += 1;
    }
  }

  return [...byEngine.values()]
    .map((cell) => ({
      engine: cell.engine,
      traces: cell.traces,
      resolved: cell.resolved,
      shipResolved: cell.shipResolved,
      shipHeld: cell.shipHeld,
      shipReverted: cell.shipReverted,
      shipFollowedUp: cell.shipFollowedUp,
      shipRejected: cell.shipRejected,
      nonShipResolved: cell.nonShipResolved,
      adverseDays: cell.adverseDays.size,
    }))
    .sort((a, b) =>
      (b.shipReverted + b.shipFollowedUp + b.shipRejected)
      - (a.shipReverted + a.shipFollowedUp + a.shipRejected)
      || a.engine.localeCompare(b.engine));
}

// ---------------------------------------------------------------------------
// Lessons — recurring evidence only, prompt-safe text
// ---------------------------------------------------------------------------

/** Engine ids are unbounded ledger text; flatten, scrub and cap before they enter prompt-bound lessons. */
function lessonField(value: string): string {
  return scrubSecrets(value).replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, MAX_ENGINE_CHARS) || 'unknown';
}

/**
 * Pure: the lessons the evidence justifies — at most one per engine,
 * emitted only when the recurring bars clear (JUDGE_SHIP_ADVERSE_MIN
 * adverse ship outcomes across JUDGE_MIN_DAYS distinct UTC days, and
 * adverse outnumbering held merges so tighter approval is net-correct).
 * Deterministic: engines arrive pre-sorted by evidence strength and the
 * result is capped at maxLessons (default JUDGE_PLAYBOOK_MAX_LESSONS).
 */
export function judgePlaybookLessons(
  evidence: readonly JudgePlaybookEngineEvidence[],
  opts: { windowMs?: number; maxLessons?: number } = {},
): string[] {
  const windowMs = opts.windowMs ?? JUDGE_PLAYBOOK_WINDOW_MS;
  const windowDays = Math.max(1, Math.round(windowMs / 86_400_000));
  const maxLessons = Math.max(1, opts.maxLessons ?? JUDGE_PLAYBOOK_MAX_LESSONS);
  const lessons: string[] = [];
  for (const cell of evidence) {
    if (lessons.length >= maxLessons) break;
    const adverse = cell.shipReverted + cell.shipFollowedUp + cell.shipRejected;
    if (adverse < JUDGE_SHIP_ADVERSE_MIN || cell.adverseDays < JUDGE_MIN_DAYS || adverse <= cell.shipHeld) {
      continue;
    }
    const parts = [
      cell.shipReverted > 0 ? `${cell.shipReverted} reverted` : null,
      cell.shipFollowedUp > 0 ? `${cell.shipFollowedUp} followed-up` : null,
      cell.shipRejected > 0 ? `${cell.shipRejected} rejected` : null,
    ].filter((part): part is string => part !== null).join(', ');
    lessons.push(
      `Judge record (${lessonField(cell.engine)}, ${windowDays}d window): ${adverse} of ${cell.shipResolved} 'ship' verdicts resolved adverse (${parts}; ${cell.shipHeld} held to merge) across ${cell.adverseDays} UTC day(s). 'ship' commits the fleet to the diff — when correctness is not clearly high or the change is wide, choose 'review' and name the missing evidence.`,
    );
  }
  return lessons;
}

// ---------------------------------------------------------------------------
// Sync — bounded read → fold → addDelta/curate, never throws
// ---------------------------------------------------------------------------

export type JudgePlaybookSyncState = 'disabled' | 'missing' | 'degraded' | 'read' | 'error';

export interface JudgePlaybookSyncResult {
  /** 'disabled' = acePlaybook off; 'missing' = no trace ledger; 'degraded' = untrustworthy read; 'error' = unexpected failure. */
  state: JudgePlaybookSyncState;
  /** Materialized traces the bounded read returned (already sinceMs-windowed). */
  traces: number;
  /** Engines carrying in-window evidence. */
  engines: number;
  /** Qualified outcome-linked traces across engines (in-window). */
  resolved: number;
  /** Lessons the fold derived this pass (post-cap). */
  lessons: number;
  /** Lessons handed to the delta writer this pass. */
  written: number;
  /** Whether curate('judge') ran this pass. */
  curated: boolean;
  /** Bounded failure text when state is 'error'; absent otherwise. */
  error?: string;
}

export interface JudgePlaybookSyncOptions {
  signal?: AbortSignal;
  /** Clock anchoring the window (default: now). */
  now?: () => Date;
  /** Evidence window in ms (default JUDGE_PLAYBOOK_WINDOW_MS). */
  windowMs?: number;
  /**
   * Effective foundry.acePlaybook flag; undefined reads live config with
   * the same `(foundry as Record<string, unknown>)['acePlaybook'] === true`
   * cast every consumer makes. Explicit false disables the sync.
   */
  acePlaybook?: boolean;
  /** Injected ledger read (tests); skips the real read when set. */
  readTraces?: (filter: { sinceMs?: number }) => JudgeTracesReadResult;
  /** Lesson sink; defaults to playbook.addDelta('judge', text). */
  writeDelta?: (text: string) => void;
  /** Section curation hook; defaults to playbook.curate('judge'). */
  curateJudge?: () => void;
  /** Per-pass lesson cap; defaults to JUDGE_PLAYBOOK_MAX_LESSONS. */
  maxLessons?: number;
}

function emptyResult(state: JudgePlaybookSyncState): JudgePlaybookSyncResult {
  return { state, traces: 0, engines: 0, resolved: 0, lessons: 0, written: 0, curated: false };
}

/**
 * The effective foundry.acePlaybook flag exactly as the consumer call
 * sites read it — through the same loadConfigReadOnly the fleet uses.
 * A config failure resolves to flag-off: it can only suppress the sync,
 * never invent lessons.
 */
function acePlaybookEnabled(): boolean {
  try {
    const foundry = loadConfigReadOnly().foundry as Record<string, unknown> | undefined;
    return foundry?.['acePlaybook'] === true;
  } catch {
    return false;
  }
}

/**
 * Refresh the 'judge' playbook section from the judge-trace ledger. Runs
 * inside the daemon's judge-playbook-sync off-tick job on the
 * self-improvement cadence; safe to call any time. Never throws: flag,
 * ledger and fold problems come back as `state`, and only a healthy,
 * complete read ever reaches the writers.
 */
export async function syncJudgePlaybookLessons(
  opts: JudgePlaybookSyncOptions = {},
): Promise<JudgePlaybookSyncResult> {
  try {
    const acePlaybook = opts.acePlaybook ?? acePlaybookEnabled();
    if (!acePlaybook) return emptyResult('disabled');
    const nowMs = (opts.now ?? (() => new Date()))().getTime();
    const windowMs = opts.windowMs ?? JUDGE_PLAYBOOK_WINDOW_MS;
    const read = opts.readTraces ?? ((filter: { sinceMs?: number }) => readJudgeTracesDetailed(filter));
    const result = read({ sinceMs: nowMs - windowMs });
    if (result.sourceState === 'missing') return emptyResult('missing');
    // 'degraded' or an incomplete read means outcome patches, unsafe
    // files or bounds make the fold untrustworthy — permanent guidance
    // is never written from partial evidence.
    if (result.sourceState !== 'healthy' || result.complete !== true) return emptyResult('degraded');

    const evidence = foldJudgePlaybookEvidence(result.traces, { nowMs, windowMs });
    const lessons = judgePlaybookLessons(evidence, {
      windowMs,
      maxLessons: opts.maxLessons ?? JUDGE_PLAYBOOK_MAX_LESSONS,
    });

    let written = 0;
    let curated = false;
    if (!opts.signal?.aborted) {
      const write = opts.writeDelta ?? ((text: string) => addDelta('judge', text));
      for (const lesson of lessons) {
        if (opts.signal?.aborted) break;
        write(lesson);
        written += 1;
      }
      // curate('judge') is the section's only compaction — merge
      // near-duplicates and retire stale low-hit entries past the cap,
      // exactly as the strategist's acePlaybook block does for 'strategy'.
      if (!opts.signal?.aborted) {
        (opts.curateJudge ?? (() => curate('judge')))();
        curated = true;
      }
    }
    return {
      state: 'read',
      traces: result.traces.length,
      engines: evidence.length,
      resolved: evidence.reduce((sum, cell) => sum + cell.resolved, 0),
      lessons: lessons.length,
      written,
      curated,
    };
  } catch (err) {
    return { ...emptyResult('error'), error: err instanceof Error ? err.message : String(err) };
  }
}
