/**
 * Attempt causal-coverage degradation → self-improvement backlog items.
 *
 * Phantom's attempt join (`listAttemptRecords` +
 * `summarizeAttemptCoverage`, the fold behind `attemptCoverage` in
 * `phm fleet status --json`) roots every dispatch-production event in
 * the window and joins it to the agent-action, outcome-record,
 * decision, autonomy-evidence and worked ledgers while scoring the
 * causal envelope each attempt carries — trajectoryId, routeSnapshot,
 * runEventSummary, routerPolicyVersion, learningEpoch and the
 * authoritative learning label chain (labelAuthoritative /
 * currentAuthoritativeLabel). That projection is the attribution spine
 * router tuning, skill outcomes and learning-epoch comparisons stand
 * on: an attempt that cannot be tied to its route, policy version,
 * epoch and label is evidence the learning loop cannot use. Until now
 * its degradation diagnostics only ever reached `phm fleet status`, a
 * report someone had to run and read: causal dimensions below the
 * fleet's own usability bars, evidence joins missing on a majority of
 * attempts, and the named gap causes (a current-schema event with no
 * authoritative label, a missing route snapshot, a stale policy
 * version) all looked like quiet tallies, never work — even though a
 * broken causal join silently starves every consumer of attempt
 * evidence.
 *
 * attemptCoverageBacklogItems carries the same bounded projection into
 * discoverBacklog, so `phm improve discover` and the scheduler's
 * autoDiscover queue it exactly like the sibling trajectory feeds
 * beside it.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. The projection is computed by the same bounded,
 *    never-throwing reads `phm fleet status` performs —
 *    listAttemptRecords over the windowed ledger tails plus the pure
 *    summarizeAttemptCoverage fold. Nothing is written and no network
 *    is touched; a degraded source read collapses to an empty slice
 *    inside the join, which surfaces here as missing coverage — the
 *    prompts name that ambiguity rather than asserting which side
 *    broke.
 *  - The fleet's own verdicts only. causal cells emit only on
 *    causalWeak.reasons — dimensions the fold itself marked below
 *    threshold (0.95 foundation / 0.8 label) over at least
 *    CAUSAL_WEAK_MIN_ATTEMPTS attempts — then require the recurrence
 *    bars on top: at least ATTEMPT_CAUSAL_GAP_MIN missing joins and a
 *    missing share of at least ATTEMPT_CAUSAL_GAP_RATE, so cohort
 *    edge and scattered attrition stay quiet. Coverage cells emit
 *    only at the same absolute-plus-majority signature the sibling
 *    trajectory feed applies. Cause cells emit only on
 *    causalGapDiagnostics.actionableCauses — the fold's own
 *    policy-suppression-excluded etiology — at the same bars, and the
 *    three stale-* causes are excluded by name: they are the expected
 *    cohort rotation after a ROUTER_POLICY_VERSION or learning-epoch
 *    bump and self-heal as new attempts land.
 *  - Fleet machinery only. The attempt projection describes this
 *    fleet's own ledgers, so items emit only for the fleet's own
 *    repository (ashlrai/phantom or its bare phantom shorthand).
 *  - Dedup is downstream. The item id hashes only the cell identity
 *    (one causal dimension, one coverage kind or one gap cause —
 *    never the counts or timestamps), so a refresh re-derives the
 *    same id and appendUserBacklogItems adds only what is new.
 *  - Every emitted prompt keeps the evidence framing: counts are
 *    quoted only as recorded, the window and cohort sizes are named,
 *    the brief names the projection, the ledgers, the report command
 *    and where the fix surfaces live, with the usual no-change escape
 *    — including the version-bump rotation the stale causes describe.
 */
import { createHash } from 'node:crypto';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import {
  listAttemptRecords,
  summarizeAttemptCoverage,
  type AttemptCausalGapCause,
  type AttemptCoverageStatus,
  type AttemptRecordCoverage,
} from '../autonomy/attempt-records.js';
import { scrubSecrets } from '../util/scrub.js';

/** Projection window: seven days, the same recurrence window the sibling trajectory feed uses. */
export const ATTEMPT_COVERAGE_WINDOW_HOURS = 24 * 7;
/** Attempt cohort cap — the same 500 `phm fleet status` folds. */
export const ATTEMPT_COVERAGE_RECORD_LIMIT = 500;
/** Items one call may emit; the cell set is bounded but unbounded in principle. */
export const ATTEMPT_COVERAGE_MAX_ITEMS = 8;
const ATTEMPT_COVERAGE_ITEM_HARD_MAX = 25;
/**
 * Missing joins needed before one causal-dimension or coverage-kind
 * cell emits, and the share of the causal denominator / attempt cohort
 * that must be missing it — absolute recurrence plus a material-share
 * signature, the same bars the sibling trajectory feed applies.
 */
export const ATTEMPT_COVERAGE_GAP_MIN = 8;
export const ATTEMPT_COVERAGE_GAP_RATE = 0.5;
/**
 * Missing causal joins needed before one causalWeak dimension cell
 * emits, and the missing share of its own denominator — the fleet's
 * below-bar verdict (0.95 / 0.8 coverage) already fired, so this bar
 * only asks the gap be recurring and material, not cohort edge.
 */
export const ATTEMPT_CAUSAL_GAP_MIN = 8;
export const ATTEMPT_CAUSAL_GAP_RATE = 0.2;
/** Gap-cause occurrences needed before one etiology cell emits. */
export const ATTEMPT_CAUSE_MIN = 8;
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;

/**
 * Stale-* causes are excluded from emission by name: they record
 * attempts stamped under a superseded ROUTER_POLICY_VERSION, learning
 * epoch or label authority — the expected cohort rotation after a
 * version bump, which self-heals as new attempts land inside the
 * window. The current* causal dimensions still emit because persistent
 * current-side weakness is writer breakage, not rotation.
 */
const TRANSIENT_CAUSES = new Set<AttemptCausalGapCause>([
  'stale-router-policy-version',
  'stale-learning-epoch',
  'stale-authoritative-label',
]);

export interface AttemptCoverageItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Projection window in hours (default ATTEMPT_COVERAGE_WINDOW_HOURS). */
  windowHours?: number;
  /** Attempt cohort cap for the real read (default ATTEMPT_COVERAGE_RECORD_LIMIT). */
  recordLimit?: number;
  /** Most items one call emits (default ATTEMPT_COVERAGE_MAX_ITEMS, hard-capped). */
  limit?: number;
  /**
   * Injected projection (tests); skips the attempt read when set. Same
   * contract as summarizeAttemptCoverage's output: an explicit null
   * means the evidence is withheld, never zero-filled tallies.
   */
  summary?: AttemptCoverageStatus | null;
}

/** Ledger-recorded names are unbounded text; flatten, scrub and cap before use. */
function fieldText(value: string, max: number = 96): string {
  return scrubSecrets(value).replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, max);
}

function pct(rate: number): string {
  if (!Number.isFinite(rate)) return 'unknown';
  return `${Math.round(Math.max(0, Math.min(1, rate)) * 100)}%`;
}

/** What each evidence-join dimension reads, for prompt framing. */
const COVERAGE_SOURCE: Record<keyof AttemptRecordCoverage, string> = {
  agentAction: 'the agent-action ledger (fleet agent actions)',
  outcomeRecord: 'the outcome-record ledger (autonomy outcomes)',
  decision: 'the decision ledger (jev/decisions)',
  evidence: 'the autonomy evidence-pack ledger',
  worked: 'the worked ledger',
};

/** What each causal dimension measures and where its stamp lives. */
const CAUSAL_DIM: Record<string, { label: string; source: string }> = {
  trajectoryId: {
    label: 'trajectory id',
    source: 'the trajectoryId dispatch-production events stamp so the attempt resolves to its trajectory record',
  },
  routeSnapshot: {
    label: 'route snapshot',
    source: 'the routeSnapshot block (backend/tier/model/assignedBy/reason) the dispatch writer records',
  },
  runEventSummary: {
    label: 'run-event summary',
    source: 'the runEventSummary causal summary the dispatch writer attaches',
  },
  routerPolicyVersion: {
    label: 'router policy version',
    source: 'the routerPolicyVersion stamp pinned to ROUTER_POLICY_VERSION in src/core/learning/causal.ts',
  },
  currentRouterPolicyVersion: {
    label: 'current router policy version',
    source: 'the CURRENT ROUTER_POLICY_VERSION — events stamped before the last policy bump read stale until they age out of the window',
  },
  learningEpoch: {
    label: 'learning epoch',
    source: 'the learningEpoch stamp (learningEpochFromTimestamp in src/core/learning/causal.ts)',
  },
  currentLearningEpoch: {
    label: 'current learning epoch',
    source: 'the CURRENT learning epoch — events stamped under a superseded epoch read stale until they age out of the window',
  },
  labelAuthoritative: {
    label: 'authoritative learning label',
    source: 'the authoritative label chain — labelBasis/learningLabel the learning-label writers stamp on dispatch-production events',
  },
  currentAuthoritativeLabel: {
    label: 'current authoritative learning label',
    source: 'a CURRENT authoritative label — requires the current policy version, the current epoch, a route snapshot, a run summary and no policy suppression',
  },
};

/** What each actionable gap cause means, for prompt framing. */
const CAUSE_TEXT: Record<string, string> = {
  'current-writer-unlabeled-attempt':
    'a current-schema dispatch event — current policy version and learning epoch, route snapshot and run summary all present — still carries no authoritative learning label, so the current writer stopped stamping labelBasis/learningLabel',
  'missing-authoritative-label':
    'the event carries causal fields but no authoritative learning label at all',
  'missing-trajectory-id':
    'the dispatch event carries no usable trajectoryId',
  'missing-route-snapshot':
    'the dispatch event carries no routeSnapshot block (backend/tier/model/assignedBy/reason)',
  'missing-run-summary':
    'the dispatch event carries no runEventSummary causal summary',
  'missing-router-policy-version':
    'the dispatch event carries no routerPolicyVersion stamp',
  'missing-learning-epoch':
    'the dispatch event carries no learningEpoch stamp',
  'legacy-unlabeled-attempt':
    'the event carries none of the causal envelope fields — a pre-causal-schema row still inside the window or a writer bypassing the envelope',
};

const NO_CHANGE = 'If the window has rolled forward, the counts trace to a bounded-cohort edge (events beyond the record cap legitimately cannot join), a just-rotated policy version or learning epoch whose stale cohort is still inside the window, or deliberate operator state — report no-change and name the evidence.';

const EVIDENCE = 'The evidence is the attempt-coverage projection (`attemptCoverage.coverage`, `.causalCoverage`, `.causalWeak`, `.causalGapDiagnostics` and `.gaps` in `phm fleet status --json`), computed by listAttemptRecords + summarizeAttemptCoverage (src/core/autonomy/attempt-records.ts) over the bounded windowed tails of the dispatch production-events, agent-action, outcome-record, decision (jev/decisions), autonomy-evidence, worked and proposal ledgers; the "Attempt coverage:" section of `phm fleet status` prints the same fold.';

interface Cell {
  key: string;
  title: string;
  prompt: string;
}

function causalCells(summary: AttemptCoverageStatus): Cell[] {
  const weak = summary.causalWeak;
  if (!weak?.weak) return [];
  const attempts = summary.attempts;
  const cells: Cell[] = [];
  for (const reason of weak.reasons ?? []) {
    const kind = fieldText(String(reason.kind), 40);
    const dim = CAUSAL_DIM[kind];
    if (!dim) continue;
    const denominator = reason.denominator ?? attempts;
    if (!Number.isFinite(reason.rate) || denominator <= 0) continue;
    const missing = Math.max(0, denominator - reason.count);
    const missingRate = 1 - reason.rate;
    if (missing < ATTEMPT_CAUSAL_GAP_MIN || missingRate < ATTEMPT_CAUSAL_GAP_RATE) continue;
    cells.push({
      key: `causal:${kind}`,
      title: `Attempt causal join: ${dim.label} covers ${reason.count}/${denominator} (${pct(reason.rate)}, below the ${pct(reason.threshold)} bar)`,
      prompt: [
        `Phantom's attempt join found ${dim.label} coverage below the fleet's own usability bar: ${reason.count} of ${denominator} in-window attempts carry it (rate ${pct(reason.rate)} < ${pct(reason.threshold)}), leaving ${missing} attempts (${pct(missingRate)}) the learning loop cannot attribute — ${dim.source}.`,
        '',
        `${EVIDENCE} The causal dimensions are scored per attempt inside summarizeAttemptCoverage; causalWeak.reasons records this dimension's own below-threshold verdict.`,
        '',
        `Find out why ${dim.label} stopped joining: check whether the writers that stamp it (the dispatch-production event writers in src/core/daemon/loop.ts and the learning-label machinery in src/core/learning/causal.ts and src/core/learning/attempt-shape.ts) still record it on every attempt, whether a schema or identity change dropped the field, and whether the bounded window read is truncating the ledger. For the current* dimensions, first rule out a just-rotated ROUTER_POLICY_VERSION or learning epoch — the stale cohort inside the window is expected and self-heals. Fix the capture or the join in this repository's src/. ` + NO_CHANGE,
      ].join('\n'),
    });
  }
  return cells;
}

function causeCells(summary: AttemptCoverageStatus): Cell[] {
  const diagnostics = summary.causalGapDiagnostics;
  const attempts = summary.attempts;
  if (!diagnostics || attempts <= 0) return [];
  const cells: Cell[] = [];
  for (const entry of diagnostics.actionableCauses ?? []) {
    const cause = fieldText(String(entry.cause), 60) as AttemptCausalGapCause;
    if (TRANSIENT_CAUSES.has(cause)) continue;
    if (entry.count < ATTEMPT_CAUSE_MIN || entry.count < attempts * ATTEMPT_CAUSAL_GAP_RATE) continue;
    const meaning = CAUSE_TEXT[cause] ?? `the recorded gap cause '${cause}'`;
    cells.push({
      key: `cause:${cause}`,
      title: `Attempt causal gap: ${cause} on ${entry.count} of ${attempts} attempts`,
      prompt: [
        `Phantom's attempt join attributed ${entry.count} of ${attempts} in-window attempts the causal gap cause '${cause}' — ${meaning}. The fold's own etiology lists this cause because it is not policy suppression and not expected version rotation; attempts carrying it cannot produce a current-authoritative learning label.`,
        '',
        `${EVIDENCE} causalGapDiagnostics.actionableCauses groups every attempt carrying at least one causal gap by cause, excluding policy-suppressed attempts; the transient stale-* causes are filtered out of this feed because they are the expected cohort rotation after a version bump.`,
        '',
        `Find out why attempts carry this cause: check the dispatch-production event writers (src/core/daemon/loop.ts dispatchProduction paths and src/core/fleet/dispatch-production-ledger.ts) for the field or label the cause names, the learning-label writers in src/core/learning/causal.ts and src/core/learning/attempt-shape.ts for the authoritative-label contract, and whether a bounded read is truncating the ledger so joins fail closed. Fix the capture or the join in this repository's src/. ` + NO_CHANGE,
      ].join('\n'),
    });
  }
  return cells;
}

function coverageCells(summary: AttemptCoverageStatus): Cell[] {
  const attempts = summary.attempts;
  if (attempts <= 0) return [];
  const cells: Cell[] = [];
  for (const gap of summary.gaps ?? []) {
    const kind = fieldText(String(gap.kind), 40) as keyof AttemptRecordCoverage;
    const source = COVERAGE_SOURCE[kind];
    if (!source) continue;
    if (gap.count < ATTEMPT_COVERAGE_GAP_MIN || gap.count < attempts * ATTEMPT_COVERAGE_GAP_RATE) continue;
    cells.push({
      key: `coverage:${kind}`,
      title: `Attempt join misses ${kind} evidence on ${gap.count} of ${attempts} attempts`,
      prompt: [
        `Phantom's attempt join found ${gap.count} of ${attempts} in-window dispatch-rooted attempts carry no ${kind} coverage — a majority-missing join, so this dimension's own ledger either stopped joining for most attempts or its bounded read is coming back empty.`,
        '',
        `${EVIDENCE} The missing dimension reads ${source}.`,
        '',
        `Find out why ${kind} evidence stopped joining: check whether ${source} stopped recording for these attempts, whether its join keys (trajectory/run/proposal/attempt ids, or the narrow repo+item timestamp fallback) drifted from what the dispatch-production events carry, or whether the bounded read is truncating the ledger — a degraded source read collapses to an empty slice inside the join and produces exactly this signature. Fix the capture or the join in this repository's src/. ` + NO_CHANGE,
      ].join('\n'),
    });
  }
  return cells;
}

function cellItem(cell: Cell, repo: string): CloudBacklogItem {
  const id = `attempt-coverage-${createHash('sha256').update(`attempt-coverage:${cell.key}`).digest('hex').slice(0, 16)}`;
  return {
    id,
    title: cell.title.slice(0, MAX_TITLE_CHARS),
    prompt: cell.prompt,
    area: 'attempt-evidence',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for attempt causal-coverage degradation: below-bar
 * causal dimensions, majority-missing evidence joins and recurring
 * non-transient gap causes. Total: a withheld projection, another
 * repository or any read failure yields no items rather than throwing
 * into discovery.
 */
export async function attemptCoverageBacklogItems(opts: AttemptCoverageItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    const target = repo.toLowerCase();
    if (target !== 'ashlrai/phantom' && target !== 'phantom') return [];
    const windowHours = opts.windowHours ?? ATTEMPT_COVERAGE_WINDOW_HOURS;
    const summary = opts.summary !== undefined
      ? opts.summary
      : summarizeAttemptCoverage(
          listAttemptRecords({ windowHours, limit: opts.recordLimit ?? ATTEMPT_COVERAGE_RECORD_LIMIT }),
          windowHours,
        );
    if (summary === null) return [];

    const cells: Cell[] = [
      ...causalCells(summary),
      ...causeCells(summary),
      ...coverageCells(summary),
    ];

    const limit = Math.max(1, Math.min(opts.limit ?? ATTEMPT_COVERAGE_MAX_ITEMS, ATTEMPT_COVERAGE_ITEM_HARD_MAX));
    // Causal-dimension verdicts first (the fleet's own below-bar
    // diagnosis), then the named etiology, then evidence-join gaps;
    // identity keys last so the order is total and deterministic.
    const rank = (cell: Cell): number =>
      cell.key.startsWith('causal:') ? 0 : cell.key.startsWith('cause:') ? 1 : 2;
    cells.sort((a, b) => rank(a) - rank(b) || a.key.localeCompare(b.key));
    return cells.slice(0, limit).map((cell) => cellItem(cell, repo));
  } catch {
    return [];
  }
}
