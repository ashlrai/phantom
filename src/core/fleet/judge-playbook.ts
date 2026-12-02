/**
 * Judge-playbook producer — distills recurring adverse judge-verdict
 * patterns from the judge-trace store into ACE 'judge' playbook deltas.
 *
 * ~/.ashlr/vision/playbook.jsonl (src/core/vision/playbook.ts) is the
 * M149 ACE delta-curated lesson store: when foundry.acePlaybook === true,
 * renderPlaybook('judge') feeds the fleet manager's JUDGE_SYSTEM rubric an
 * '=== ACCUMULATED JUDGE LESSONS === block on every judgeProposal call —
 * yet until this module no production path ever wrote a 'judge'-section
 * entry (addDelta's only callers wrote 'strategy'), so the rendered
 * channel was permanently empty. The improve loop's judge-starved cell
 * (src/core/improve/vision-playbook-backlog.ts) is the evidence fold for
 * exactly that state.
 *
 * syncJudgePlaybookLessons is the missing producer. On a bounded cadence
 * it folds the judge-trace ledger (src/core/fleet/judge-trace.ts —
 * readJudgeTracesDetailed's bounded, safety-checked, patch-materializing
 * read) into per-engine verdict/outcome evidence and, when any engine's
 * 'ship' verdicts keep resolving adverse, appends ONE roster lesson
 * through addDelta('judge') naming the engines. The lesson names the
 * engines and the recorded pattern but never counts — a frozen tally
 * would mislead as the ledger grows — so addDelta's near-duplicate dedupe
 * merges repeat confirmations into hits on the one entry instead of
 * growing the file, and curate('judge') then compacts the section exactly
 * like the strategist's curate('strategy').
 *
 * The roster is one entry, not one per engine, because the store's own
 * dedupe is the contract: same-template lessons differing only in the
 * engine name score ≥0.85 token overlap and merge — per-engine entries
 * would collapse into whichever name was written first and silently drop
 * the rest. A single roster keeps every recurring engine visible to the
 * judge. The trade-off is roster stickiness: when the engine set changes,
 * the new text still near-matches the recorded one, so hits accrue on the
 * earlier roster — the names it carries were all genuinely recurring when
 * written, and curate's stale retirement eventually cycles the entry.
 *
 * Honesty rules, same as the sibling maintenance passes:
 *  - Never throws; every failure path returns a result, not an exception.
 *  - Flag-gated: the same foundry.acePlaybook === true the render side
 *    checks — a disabled feature neither renders nor learns.
 *  - Throttled: JUDGE_PLAYBOOK_THROTTLE_MS between completed passes,
 *    recorded in <ashlr home>/judge-playbook.json (best-effort; a corrupt
 *    or missing file simply re-runs). `force` bypasses for tests/manual
 *    runs and still records the completed pass.
 *  - Healthy-only evidence: a degraded or incomplete trace read, or a
 *    missing ledger, writes nothing — partial evidence never becomes a
 *    lesson. 'missing' is a clean empty store, not degraded.
 *  - Recurring bars mirror the judge-backlog feed's: at least
 *    JUDGE_PLAYBOOK_ADVERSE_MIN adverse ship outcomes across
 *    JUDGE_PLAYBOOK_MIN_DAYS distinct UTC days inside
 *    JUDGE_PLAYBOOK_WINDOW_MS. One unlucky rejection never becomes a
 *    permanent prompt line.
 *  - Qualified outcomes only: isQualifiedJudgeOutcome decides — an
 *    unqualified 'merged' label, an absent outcomeBasis, or a missing
 *    outcome never counts. 'review'/'noise'/'harmful' verdicts are
 *    validated caution, never the adverse cell, and a qualified 'merged'
 *    ship outcome is held work, not adverse.
 *  - Bounded: at most JUDGE_PLAYBOOK_MAX_LESSONS deltas per pass, engine
 *    labels scrubbed and capped before they enter prompt-bound text.
 *  - Advisory, not a gate: the lesson is prompt context the judge still
 *    weighs; it never blocks a verdict. Entries persist until curate's
 *    stale retirement — hits only grow while the pattern keeps recurring,
 *    so a cleared pattern stops being confirmed and ages out of the
 *    rendered set the same way strategy lessons do.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { ancillaryStopReason, type AncillaryBudgetOptions, type AncillarySkipReason } from './ancillary-budget.js';
import {
  isQualifiedJudgeOutcome,
  judgeTracesDir,
  readJudgeTracesDetailed,
  type JudgeTrace,
  type JudgeTracesReadResult,
} from './judge-trace.js';
import { addDelta, curate, getEntries } from '../vision/playbook.js';
import { scrubSecrets } from '../util/scrub.js';
import type { AshlrConfig } from '../types.js';

/** Minimum gap between completed syncs — lessons accumulate slowly; daily is plenty. */
export const JUDGE_PLAYBOOK_THROTTLE_MS = 24 * 60 * 60 * 1000;
/** Evidence window: the same seven days the judge-backlog feed anchors on. */
export const JUDGE_PLAYBOOK_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
/** Adverse ship outcomes one engine needs before its pattern is recurring. */
export const JUDGE_PLAYBOOK_ADVERSE_MIN = 3;
/** Distinct UTC days the adverse outcomes must span — recurring means recorded across days. */
export const JUDGE_PLAYBOOK_MIN_DAYS = 2;
/** Engine names one roster lesson may carry; overflow collapses into "+N more". */
export const JUDGE_PLAYBOOK_MAX_LESSONS = 8;
/** Future-skew allowance on trace timestamps, same convention the reader tolerates. */
const JUDGE_PLAYBOOK_FUTURE_SKEW_MS = 60_000;
/** Ledger-recorded engine ids are unbounded text; flatten, scrub and cap before prompt use. */
const MAX_ENGINE_CHARS = 96;

export interface JudgePlaybookSync {
  /** True when the cadence state file short-circuited the pass. */
  throttled: boolean;
  /** True when foundry.acePlaybook !== true — the render side is off, so nothing learns. */
  disabled: boolean;
  /** True when the trace read was degraded or incomplete — no lessons were distilled. */
  degraded: boolean;
  /** Ancillary-budget stop reason when the pass was cut short. */
  skippedReason?: AncillarySkipReason;
  /** Materialized in-window traces the fold saw. */
  traces: number;
  /** Engines whose adverse ship outcomes crossed the recurring bars. */
  engines: number;
  /** addDelta('judge', ...) calls issued this pass. */
  deltas: number;
  /** Judge-section entries the pass created (dedupe confirmations are not counted). */
  added: number;
}

export interface JudgePlaybookSyncOptions extends AncillaryBudgetOptions {
  /** Bypass the throttle (tests / manual runs); a completed pass still records. */
  force?: boolean;
  /** Injectable clock + state path for deterministic tests. */
  nowMs?: number;
  stateFile?: string;
  /**
   * Injected ledger read (tests); skips the real read when set. Same
   * contract as judgeBacklogItems' readTraces — the caller still applies
   * the healthy-only bar and the window fold.
   */
  readTraces?: (filter: { sinceMs?: number }) => JudgeTracesReadResult;
}

/** Throttle state lives beside the evidence it paces: <ashlr home>/judge-playbook.json. */
function defaultStateFile(): string {
  return join(dirname(judgeTracesDir()), 'judge-playbook.json');
}

/** The trace's realized-evidence time: outcomeAt when an outcome linked, else the verdict's ts. */
function traceEventMs(trace: JudgeTrace): number | null {
  const ms = Date.parse(trace.outcomeAt ?? trace.ts);
  return Number.isFinite(ms) ? ms : null;
}

const dayOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

/** Engine ids are ledger-recorded unbounded text; flatten, scrub and cap before prompt use. */
function engineText(value: string): string {
  return scrubSecrets(value).replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, MAX_ENGINE_CHARS);
}

interface EngineFold {
  engine: string;
  /** Qualified 'ship' verdicts with a realized outcome inside the window. */
  shipResolved: number;
  /** 'ship' verdicts whose qualified outcome was reverted, followed-up or rejected. */
  shipAdverse: number;
  /** Distinct UTC days the adverse outcomes landed on. */
  adverseDays: Set<string>;
}

/** One engine whose adverse ship outcomes cross the recurring bars. */
export interface JudgeAdverseShipPattern {
  engine: string;
  /** Qualified 'ship' verdicts with a realized outcome inside the window. */
  shipResolved: number;
  /** reverted + followed-up + rejected qualified ship outcomes. */
  shipAdverse: number;
  /** Distinct UTC days the adverse outcomes landed on. */
  days: number;
}

/**
 * Pure: fold materialized traces into per-engine adverse-ship evidence.
 * Traces outside the window (on outcomeAt ?? ts), undated traces and
 * traces with no engine label contribute nothing; only
 * isQualifiedJudgeOutcome rows enter the outcome tallies.
 */
function foldEngineAdverse(
  traces: readonly JudgeTrace[],
  nowMs: number,
  windowMs: number,
): Map<string, EngineFold> {
  const folds = new Map<string, EngineFold>();
  const since = nowMs - windowMs;
  const until = nowMs + JUDGE_PLAYBOOK_FUTURE_SKEW_MS;
  for (const trace of traces) {
    const eventMs = traceEventMs(trace);
    if (eventMs === null || eventMs < since || eventMs > until) continue;
    const engine = typeof trace.judgeEngine === 'string' ? trace.judgeEngine.trim() : '';
    if (engine === '') continue;
    if (!isQualifiedJudgeOutcome(trace)) continue;
    let cell = folds.get(engine);
    if (cell === undefined) {
      cell = { engine, shipResolved: 0, shipAdverse: 0, adverseDays: new Set() };
      folds.set(engine, cell);
    }
    if (trace.verdict !== 'ship') continue;
    cell.shipResolved += 1;
    if (trace.outcome === 'merged') continue;
    // Every other qualified outcome on a ship verdict means the approval
    // did not hold: 'rejected' never landed, 'reverted'/'followed-up'
    // landed and then needed repair.
    cell.shipAdverse += 1;
    cell.adverseDays.add(dayOf(eventMs));
  }
  return folds;
}

/**
 * The recurring adverse-ship patterns inside `traces`: engines whose
 * qualified 'ship' outcomes reach JUDGE_PLAYBOOK_ADVERSE_MIN across
 * JUDGE_PLAYBOOK_MIN_DAYS distinct UTC days, worst first. Shared by the
 * producer (which writes the lessons) and the playbook backlog feed
 * (which uses a non-empty result as proof the judge channel should hold
 * entries). Pure — no reads, no writes.
 */
export function recurringAdverseShipPatterns(
  traces: readonly JudgeTrace[],
  nowMs: number,
  windowMs: number = JUDGE_PLAYBOOK_WINDOW_MS,
): JudgeAdverseShipPattern[] {
  const patterns: JudgeAdverseShipPattern[] = [];
  for (const cell of foldEngineAdverse(traces, nowMs, windowMs).values()) {
    if (cell.shipAdverse < JUDGE_PLAYBOOK_ADVERSE_MIN || cell.adverseDays.size < JUDGE_PLAYBOOK_MIN_DAYS) continue;
    patterns.push({ engine: cell.engine, shipResolved: cell.shipResolved, shipAdverse: cell.shipAdverse, days: cell.adverseDays.size });
  }
  return patterns.sort((a, b) => b.shipAdverse - a.shipAdverse || a.engine.localeCompare(b.engine));
}

/** Active (non-retired) 'judge'-section entries currently in the store. */
function activeJudgeEntries(): number {
  try {
    return getEntries().filter((e) => e.section === 'judge' && !e.retired).length;
  } catch {
    return 0;
  }
}

/**
 * One sync pass: fold qualified judge-trace outcomes into recurring
 * adverse-ship patterns and confirm each as a 'judge' playbook delta.
 * Never throws.
 */
export async function syncJudgePlaybookLessons(
  cfg: AshlrConfig,
  opts: JudgePlaybookSyncOptions = {},
): Promise<JudgePlaybookSync> {
  const result: JudgePlaybookSync = {
    throttled: false, disabled: false, degraded: false,
    traces: 0, engines: 0, deltas: 0, added: 0,
  };
  const interrupted = (): boolean => {
    const reason = ancillaryStopReason(opts);
    if (!reason) return false;
    result.skippedReason = reason;
    return true;
  };
  try {
    if (interrupted()) return result;
    if ((cfg.foundry as Record<string, unknown> | undefined)?.['acePlaybook'] !== true) {
      result.disabled = true;
      return result;
    }

    const now = opts.nowMs ?? Date.now();
    const stateFile = opts.stateFile ?? defaultStateFile();

    // Throttle (best-effort state file; a corrupt file simply re-runs).
    if (opts.force !== true) {
      try {
        if (existsSync(stateFile)) {
          const raw = JSON.parse(readFileSync(stateFile, 'utf8')) as Record<string, unknown>;
          const last = typeof raw['lastSyncAt'] === 'number' ? raw['lastSyncAt'] : 0;
          if (now - last < JUDGE_PLAYBOOK_THROTTLE_MS) {
            result.throttled = true;
            return result;
          }
        }
      } catch {
        /* re-run */
      }
    }
    if (interrupted()) return result;

    const windowMs = JUDGE_PLAYBOOK_WINDOW_MS;
    const read = opts.readTraces ?? ((filter: { sinceMs?: number }) => readJudgeTracesDetailed(filter));
    const traceRead = read({ sinceMs: now - windowMs });
    // Healthy-only evidence bar, same as the backlog fold: 'missing' is a
    // clean empty store; 'degraded' or an incomplete read means outcome
    // patches, unsafe files or bounds make the fold untrustworthy.
    if (traceRead.sourceState === 'degraded' || traceRead.complete !== true) {
      result.degraded = true;
      return result;
    }
    if (interrupted()) return result;
    if (traceRead.sourceState !== 'healthy' || traceRead.traces.length === 0) {
      recordCompletedSync(stateFile, now);
      return result;
    }

    const all = recurringAdverseShipPatterns(traceRead.traces, now, windowMs);
    result.traces = traceRead.traces.length;
    result.engines = all.length;

    if (all.length > 0) {
      // Sanitise every crossing engine, dedupe post-scrub collisions, cap
      // the named roster — overflow is reported honestly as "+N more".
      const named = [...new Set(all.map((p) => engineText(p.engine)).filter((e) => e !== ''))]
        .slice(0, JUDGE_PLAYBOOK_MAX_LESSONS);
      if (named.length > 0) {
        const before = activeJudgeEntries();
        addDelta('judge', judgeLessonText(named, all.length - named.length));
        result.deltas = 1;
        result.added = Math.max(0, activeJudgeEntries() - before);
        // Compaction parity with the strategist's curate('strategy'): merges
        // near-duplicates and retires stale low-hit entries past the cap.
        curate('judge');
      }
    }

    recordCompletedSync(stateFile, now);
    return result;
  } catch {
    return result;
  }
}

/** The stable roster lesson the recurring engines earn — names them, never a frozen count. */
function judgeLessonText(named: readonly string[], more: number): string {
  const list = named.map((e) => `'${e}'`).join(', ');
  const tail = more > 0 ? ` and ${more} more` : '';
  return `Judge engines ${list}${tail} have repeatedly shipped proposals that resolved rejected, reverted or followed-up. Weigh their borderline 'ship' verdicts as 'review'.`;
}

function recordCompletedSync(stateFile: string, now: number): void {
  try {
    mkdirSync(dirname(stateFile), { recursive: true });
    writeFileSync(stateFile, JSON.stringify({ lastSyncAt: now }) + '\n', 'utf8');
  } catch {
    // Best-effort cadence state; a failed write simply re-runs next pass.
  }
}
