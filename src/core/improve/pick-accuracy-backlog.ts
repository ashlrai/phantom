/**
 * Selector pick-grader accuracy journal → self-improvement backlog items.
 *
 * Every non-dry `phm select` pass ends by grading the funded picks it
 * journals to <runs>/selector/picks.jsonl against <runs>/metrics/jobs.jsonl
 * (src/cli/select.ts → src/core/fleet/pick-grade-sync.ts syncPickGrades →
 * src/core/fleet/pick-grader.ts runPickGrader): each pick is graded 24h and
 * 7d after its `at`, and every grade appends one
 * {pickId, window, gradedAt, predicted, realized, hit, features} row to
 * ~/.ashlr/picks/grades.jsonl under the OS home — the writer resolves
 * homedir()/.ashlr/picks independent of ASHLR_HOME. pickGradeBacklogItems
 * folds whether grades LAND (coverage starvation); selectorPicksBacklogItems
 * folds what the picks' JOBS did (empty, declined, aborted, unmerged,
 * never-launched). Nothing folds whether the grades say the predictor
 * itself is any good.
 *
 * The grade's `hit` is the system's own verdict on its merge prediction:
 * `predicted` is predict(weights, {mergeRate}) — the recorded smoothed
 * merge prior the outcome-learning cells supply, weighted by the SGD step
 * (defaultWeights {mergeRate: 1}, so early grades read the prior at face
 * value) — and `realized` is the fixed merged/used blend, which for queue
 * picks collapses to {0, used-only, merged} because stars/installs have no
 * per-pick channel and stay unmeasured. `hit` therefore reads "the merge
 * prediction's side-of-0.5 call matched whether the pick actually merged".
 * A sustained hit rate below one half is the merge prior being worse than
 * chance at ranking what the selector funds — evidence about the
 * outcome-learning calibration that feeds predictedValue, the same fold
 * learned-seat-evidence routes on. `mae` is the mean |predicted − realized|
 * the accuracy line already prints; a sustained value at or above the
 * uninformative-predictor bound means the scores are far from what picks
 * realized.
 *
 * Until now the journal's only readers were runPickGrader itself (which
 * appends and SGD-updates weights.json beside it — advisory, nothing
 * routes on it yet), pickGradeBacklogItems' coverage fold (row counts and
 * dates only, never the verdict fields) and `phm select`'s accuracy line
 * on stderr — a report someone had to run. A weight model that kept
 * missing, or merge priors that kept pointing funding at work that did
 * not hold, looked like a string of numbers on a line nobody folded,
 * never work.
 *
 * pickAccuracyBacklogItems carries the recurring adverse cells into
 * discoverBacklog, so `phm improve discover` and the scheduler's
 * autoDiscover queue them like the sibling fleet-evidence sources beside
 * it.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. One bounded no-follow tail is read once through
 *    readLedgerTail; nothing is written and no network is touched. A
 *    missing journal yields no items — the grader has recorded no grades
 *    yet, a clean empty source, not a guess; an unreadable, non-file or
 *    symlinked journal yields no items either.
 *  - Rows count only under the writer's PickGrade contract: a non-empty
 *    pickId within the recorded-id bound, window '24h'/'7d', a finite
 *    gradedAt, finite predicted and realized inside the writer's [0,1]
 *    clamp, and a boolean hit. Malformed lines are counted, never
 *    guessed; the fold dedupes nothing — the writer already guarantees
 *    one row per (pick, window), and a replayed row is the same verdict
 *    counted again only if a producer double-wrote, which the prompt
 *    states as recorded counts.
 *  - Windowed on the grade. Only rows whose gradedAt sits inside the
 *    evidence window count toward a cell; rows outside it are context
 *    the prompts quote as coverage, never evidence. A truncated tail or
 *    ignored lines make every count a recorded floor ("at least"),
 *    stated in the prompts.
 *  - Recurring means recorded across days AND enough grades for a rate
 *    to mean something: a (window, kind) cell emits only at
 *    PICK_ACCURACY_MIN_GRADES valid in-window grades spanning
 *    PICK_ACCURACY_MIN_DAYS distinct UTC days — one bad stretch or a
 *    two-grade fluke never queues a session.
 *  - Cells are per window: the 24h and 7d grades measure different
 *    horizons (early signals vs settled delivery), so each emits its
 *    own item and the prompts never pool them.
 *  - Fleet machinery only: the journal is this install's grader record,
 *    so items emit only for the fleet's own repository — the same
 *    last-segment 'phantom' rule the sibling fleet-evidence feeds apply.
 *  - Dedup is downstream: item ids hash the kind + window + repository
 *    identity (never the counts or timestamps), so a refresh re-derives
 *    the same id and appendUserBacklogItems adds only what is new; a
 *    fleet whose accuracy recovers simply stops re-adding.
 *  - Every emitted prompt keeps the evidence framing: counts, rates and
 *    errors are quoted only as recorded, and the brief names the journal,
 *    the grading contract and the usual no-change escape when the window
 *    no longer reproduces or the cause is owner-side.
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { GRADE_WINDOWS, type GradeWindow } from '../fleet/pick-grader.js';
import { readLedgerTail } from '../router/outcomes.js';

/** Items one call may emit; two windows × two kinds bounds the set at four. */
export const PICK_ACCURACY_BACKLOG_MAX_ITEMS = 4;
const PICK_ACCURACY_ITEM_HARD_MAX = 25;
/**
 * A cell needs this many valid in-window grades before a rate means
 * anything — hit-rate granularity at 12 is ±1/12, and a shorter streak
 * cannot separate a bad model from luck.
 */
export const PICK_ACCURACY_MIN_GRADES = 12;
/** Distinct UTC days the in-window evidence must span — recurring means recorded across days. */
export const PICK_ACCURACY_MIN_DAYS = 2;
/** Evidence window: seven days, the same convention the sibling feeds anchor on. */
export const PICK_ACCURACY_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
/** Future-skew allowance on journal timestamps, same convention the sibling folds apply. */
const PICK_ACCURACY_FUTURE_SKEW_MS = 300_000;
/**
 * Bounded tail for the grades journal — the same 16 MiB
 * readLedgerTail bound the sibling feeds apply; the journal is
 * append-only and small, so truncation is rare and stated as a floor.
 */
const PICK_ACCURACY_TAIL_BYTES = 16 * 1024 * 1024;
/** Hit rate below this is worse than an uninformative 50/50 call. */
export const PICK_ACCURACY_HIT_FLOOR = 0.5;
/**
 * Mean |predicted − realized| at or above this is no better than a
 * predictor that ignores its inputs: for two independent uniform [0,1]
 * draws the expected absolute gap is 1/3, so 0.4 sits just past the
 * "no signal" bound — a conservative bar that only fires on clearly
 * miscalibrated scores, never on ordinary spread.
 */
export const PICK_ACCURACY_MAE_BAR = 0.4;
/** Pick ids are never quoted in prompts (they carry queue identities); counted only. */
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** The fleet's own repository label: grading evidence is this install's machinery, never another target's. */
const FLEET_REPO_NAME = 'phantom';

const GRADE_WINDOW_IDS = Object.keys(GRADE_WINDOWS) as GradeWindow[];

type AccuracyKind = 'anti-predictive' | 'uncalibrated';

export interface PickAccuracyItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Home for the default grades journal (default: os.homedir()). */
  homeDir?: string;
  /** Grades journal override (default: <home>/.ashlr/picks/grades.jsonl — the writer's homedir resolution, ASHLR_HOME-independent). */
  gradesPath?: string;
  /** Injected grades-journal text (tests); skips the journal read when set — null means missing. */
  gradesText?: string | null;
  /** Most items one call emits (default PICK_ACCURACY_BACKLOG_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Clock anchoring the evidence window (default: now). */
  now?: Date;
}

/** The repository name the fleet-machinery rule matches: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const sha = (value: string): string => createHash('sha256').update(value).digest('hex').slice(0, 16);

const dayOf = (atMs: number): string => new Date(atMs).toISOString().slice(0, 10);
const isoOrNull = (ms: number | null): string | null => (ms === null ? null : new Date(ms).toISOString());

// ---------------------------------------------------------------------------
// Fold — the grades journal's pure parse and per-window accuracy cells
// ---------------------------------------------------------------------------

/** One valid grade row inside the evidence window. */
export interface AccuracyGrade {
  window: GradeWindow;
  gradedAtMs: number;
  utcDay: string;
  predicted: number;
  realized: number;
  hit: boolean;
}

/** Per-window accuracy tallies over the in-window valid grades. */
export interface WindowAccuracy {
  window: GradeWindow;
  /** Valid in-window grade rows. */
  grades: number;
  /** Grades recorded as hits (predicted and realized on the same side of 0.5). */
  hits: number;
  /** hits / grades; null when grades is 0 (never reached — cells require grades). */
  hitRate: number | null;
  /** Mean |predicted − realized| over the in-window grades; null when grades is 0. */
  mae: number | null;
  /** Distinct UTC days the in-window grades span. */
  days: Set<string>;
  /** Oldest in-window gradedAt; null when none. */
  oldestMs: number | null;
  /** Newest in-window gradedAt; null when none. */
  newestMs: number | null;
}

export interface PickAccuracyFold {
  /** Valid grade rows parsed across all windows (in- and out-of-window). */
  rows: number;
  /** Non-blank lines that were not usable grade rows. */
  malformed: number;
  /** Valid rows whose gradedAt fell outside the evidence window (context, never evidence). */
  outsideWindow: number;
  /** Per-window tallies keyed by window id; every window present, zeroed when empty. */
  windows: Record<GradeWindow, WindowAccuracy>;
  /** Valid in-window grades total across windows. */
  inWindow: number;
}

const emptyWindow = (window: GradeWindow): WindowAccuracy => ({
  window, grades: 0, hits: 0, hitRate: null, mae: null, days: new Set(), oldestMs: null, newestMs: null,
});

/**
 * Pure: parse grades.jsonl text into per-window accuracy tallies. Only
 * rows under the writer's PickGrade contract count — a non-empty pickId,
 * a '24h'/'7d' window, a finite gradedAt, finite predicted and realized
 * inside the writer's [0,1] clamp and a boolean hit. Malformed lines are
 * skipped, never guessed. Rows are windowed on gradedAt: only grades
 * written inside the evidence window (now − PICK_ACCURACY_WINDOW_MS, with
 * the sibling future-skew allowance) count toward a cell; older rows are
 * counted as outsideWindow context so a stale journal cannot fake
 * recurrence.
 */
export function foldPickAccuracyJournal(text: string, nowMs: number): PickAccuracyFold {
  const windows = Object.fromEntries(GRADE_WINDOW_IDS.map((w) => [w, emptyWindow(w)])) as Record<GradeWindow, WindowAccuracy>;
  // Local accumulators keep the public WindowAccuracy shape clean: hits and
  // absolute error sum here, then collapse to rates once the fold finishes.
  const absErr = Object.fromEntries(GRADE_WINDOW_IDS.map((w) => [w, 0])) as Record<GradeWindow, number>;
  const windowStart = nowMs - PICK_ACCURACY_WINDOW_MS;
  let rows = 0;
  let malformed = 0;
  let outsideWindow = 0;
  let inWindow = 0;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      malformed += 1;
      continue;
    }
    if (!isRecord(value)) {
      malformed += 1;
      continue;
    }
    const pickId = value['pickId'];
    const window = value['window'];
    const gradedAt = value['gradedAt'];
    const predicted = value['predicted'];
    const realized = value['realized'];
    const hit = value['hit'];
    const valid =
      typeof pickId === 'string' && pickId !== '' &&
      typeof window === 'string' && (window in GRADE_WINDOWS) &&
      typeof gradedAt === 'number' && Number.isFinite(gradedAt) &&
      typeof predicted === 'number' && Number.isFinite(predicted) && predicted >= 0 && predicted <= 1 &&
      typeof realized === 'number' && Number.isFinite(realized) && realized >= 0 && realized <= 1 &&
      typeof hit === 'boolean';
    if (!valid) {
      malformed += 1;
      continue;
    }
    rows += 1;
    const w = window as GradeWindow;
    const at = gradedAt as number;
    if (at < windowStart || at > nowMs + PICK_ACCURACY_FUTURE_SKEW_MS) {
      outsideWindow += 1;
      continue;
    }
    const stat = windows[w];
    stat.grades += 1;
    stat.days.add(dayOf(at));
    if (at < (stat.oldestMs ?? Number.POSITIVE_INFINITY)) stat.oldestMs = at;
    if (stat.newestMs === null || at > stat.newestMs) stat.newestMs = at;
    stat.hits += hit === true ? 1 : 0;
    // `valid` already proved both are finite numbers inside [0,1]; the casts
    // only satisfy the checker — no value is coerced.
    absErr[w] += Math.abs((predicted as number) - (realized as number));
    inWindow += 1;
  }
  for (const w of GRADE_WINDOW_IDS) {
    const stat = windows[w];
    stat.hitRate = stat.grades === 0 ? null : stat.hits / stat.grades;
    stat.mae = stat.grades === 0 ? null : absErr[w] / stat.grades;
  }
  return { rows, malformed, outsideWindow, windows, inWindow };
}

/** One adverse accuracy cell: a (window, kind) pair that cleared the bars. */
export interface AccuracyCell {
  kind: AccuracyKind;
  window: GradeWindow;
  stat: WindowAccuracy;
}

/**
 * Pure: reduce the fold to the adverse cells. A (window, kind) emits only
 * when the window holds at least PICK_ACCURACY_MIN_GRADES valid in-window
 * grades across PICK_ACCURACY_MIN_DAYS distinct UTC days AND the kind's
 * own bar trips — hit rate below PICK_ACCURACY_HIT_FLOOR for
 * 'anti-predictive', mae at or above PICK_ACCURACY_MAE_BAR for
 * 'uncalibrated'. Cells are returned in a fixed window-then-kind order so
 * item ordering is deterministic.
 */
export function foldPickAccuracyCells(fold: PickAccuracyFold): AccuracyCell[] {
  const cells: AccuracyCell[] = [];
  for (const window of GRADE_WINDOW_IDS) {
    const stat = fold.windows[window];
    if (stat.grades < PICK_ACCURACY_MIN_GRADES || stat.days.size < PICK_ACCURACY_MIN_DAYS) continue;
    if (stat.hitRate !== null && stat.hitRate < PICK_ACCURACY_HIT_FLOOR) {
      cells.push({ kind: 'anti-predictive', window, stat });
    }
    if (stat.mae !== null && stat.mae >= PICK_ACCURACY_MAE_BAR) {
      cells.push({ kind: 'uncalibrated', window, stat });
    }
  }
  return cells;
}

// ---------------------------------------------------------------------------
// Items
// ---------------------------------------------------------------------------

const NO_CHANGE = 'If the window has rolled forward, the accuracy recovered as weights re-fit, the grades reflect a deliberate operator state, or the cause is owner-side — report no-change and name the evidence.';

const EVIDENCE = 'The evidence is ~/.ashlr/picks/grades.jsonl under the OS home (the writer resolves homedir()/.ashlr/picks independent of ASHLR_HOME): runPickGrader in src/core/fleet/pick-grader.ts appends one {pickId, window, gradedAt, predicted, realized, hit, features} row per (pick, window) grade at the end of every non-dry `phm select` pass (src/cli/select.ts → src/core/fleet/pick-grade-sync.ts syncPickGrades), predicted = clamp01(weights.mergeRate * features.mergeRate) where features.mergeRate is the recorded smoothed merge prior the outcome-learning cells supply and weights.mergeRate is SGD-updated beside it in ~/.ashlr/picks/weights.json (advisory; nothing routes on it yet), realized the fixed merged/used blend (stars/installs have no per-pick channel and stay unmeasured, so realized is {0, used-only, merged}), and hit the recorded verdict that predicted and realized fell on the same side of 0.5 — for queue picks, whether the merge prediction\'s direction matched whether the pick actually merged. `phm select --json` reports the pass\'s grading field and text mode prints the accuracy line (`picks 24h h/n pct · mae x`) on stderr; pickGradeBacklogItems folds whether grades land at all and selectorPicksBacklogItems folds what the picks\' jobs did — neither folds whether the predictions are any good.';

const truncationNote = (lowerBound: boolean): string =>
  lowerBound ? ' A bounded journal tail was truncated, so these counts cover only the retained bytes — treat every tally as a lower bound.' : '';

const pctText = (rate: number | null): string => (rate === null ? 'unknown' : `${Math.round(rate * 100)}%`);
const numText = (value: number | null, digits = 2): string => (value === null ? 'unknown' : value.toFixed(digits));

function accuracyPrompt(cell: AccuracyCell, fold: PickAccuracyFold, lowerBound: boolean): string {
  const { stat, window, kind } = cell;
  const days = [...stat.days].sort();
  const headline = kind === 'anti-predictive'
    ? `Phantom's pick grader keeps calling merges worse than chance — the ${window} window's ${stat.grades} in-window grades recorded ${stat.hits} hit(s), a ${pctText(stat.hitRate)} hit rate across ${days.length} distinct UTC day(s) (${days.join(', ')}).`
    : `Phantom's pick grader keeps scoring far from what picks realized — the ${window} window's ${stat.grades} in-window grades show a mean |predicted − realized| of ${numText(stat.mae)}, at or above the uninformative-predictor bound, across ${days.length} distinct UTC day(s) (${days.join(', ')}).`;
  const detail = kind === 'anti-predictive'
    ? `A hit is the recorded verdict that the merge prediction's side-of-0.5 call matched whether the pick actually merged (merged is the only realized value at or above 0.5 once stars/installs stay unmeasured). ${stat.grades} grades with only ${stat.hits} hits means the predicted ≥0.5 calls and the realized merges disagreed more often than they agreed — the smoothed merge prior the outcome-learning cells supply, or the weight the SGD step has drifted it to, is pointing funding at work that does not hold at least as often as it points away from work that does. Oldest in-window grade ${isoOrNull(stat.oldestMs) ?? 'unparseable'}, newest ${isoOrNull(stat.newestMs) ?? 'unparseable'}; ${fold.outsideWindow} valid grade row(s) sit outside the window as context.${truncationNote(lowerBound)}`
    : `Mean absolute error ${numText(stat.mae)} over ${stat.grades} grades (predicted and realized both live in [0,1]; two independent uniform draws expect a gap near 0.33, so ≥0.4 means the scores carry less signal than an uninformative guess). The predicted side is predict(weights.mergeRate * features.mergeRate) — the recorded merge prior times the SGD weight — so sustained error this size means either the merge prior is miscalibrated for what picks realize or the weight has drifted off the prior without converging. Oldest in-window grade ${isoOrNull(stat.oldestMs) ?? 'unparseable'}, newest ${isoOrNull(stat.newestMs) ?? 'unparseable'}; ${fold.outsideWindow} valid grade row(s) sit outside the window as context.${truncationNote(lowerBound)}`;
  const ask = kind === 'anti-predictive'
    ? `Check whether the merge prior itself is anti-predictive for funded picks — the outcome-learning cells learnFleetOutcomes folds (src/core/routing/outcome-learning.ts, the same evidence learned-seat-evidence routes on) against the realized merge verdicts pickSignals measures (src/core/fleet/pick-grade-sync.ts) — or whether the SGD weight in ~/.ashlr/picks/weights.json has drifted the prediction off the prior (inspect the recorded weights.mergeRate and whether it is converging or oscillating). Decide the fix this repository owns: recalibrate the prior fold, bound or reset the weight step, or conclude the advisory model needs more evidence before it can route — and say which. Verify against the live shape first: \`phm select --json\` reports grading.line, and ~/.ashlr/picks/grades.jsonl vs weights.json shows the same accuracy this fold counted. If the window has rolled forward to a hit rate at or above one half — report no-change and name the evidence. Fix what lives here — the grader, the sync, the outcome fold or this feed — and keep ops-side scheduling, the pinned install and host state out of scope. ${NO_CHANGE}`
    : `Check whether the error is calibration (predicted systematically above or below realized — compare mean predicted against mean realized across the same rows) or spread (right direction, wrong magnitude): a biased model wants the prior or weight corrected, a high-variance one wants more grades before the SGD step can converge. Verify against the live shape first: \`phm select --json\` reports grading.line with the same mae this fold counted, and ~/.ashlr/picks/grades.jsonl holds the per-grade predicted/realized pairs. If the mean error sits below the bar once the window rolls — report no-change and name the evidence. Fix what lives here — the grader, the sync, the outcome fold or this feed — and keep ops-side scheduling, the pinned install and host state out of scope. ${NO_CHANGE}`;
  return [headline, '', detail, '', EVIDENCE, '', ask].join('\n');
}

function itemId(kind: AccuracyKind, window: GradeWindow, repo: string): string {
  return `pick-accuracy-${kind}-${window}-${sha(`pick-accuracy:${kind}:${window}:${repo.toLowerCase()}`)}`;
}

function makeItem(kind: AccuracyKind, window: GradeWindow, repo: string, title: string, prompt: string): CloudBacklogItem {
  return {
    id: itemId(kind, window, repo),
    title: title.slice(0, MAX_TITLE_CHARS),
    prompt,
    area: 'pick-grading',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for the pick grader's recurring adverse accuracy cells —
 * anti-predictive hit rates and uninformative-predictor error — per grade
 * window. Total: any read or fold failure yields no items rather than
 * throwing into discovery.
 */
export async function pickAccuracyBacklogItems(opts: PickAccuracyItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    if (!CLOUD_REPO_PATTERN.test(repo)) return [];
    const home = opts.homeDir ?? homedir();
    const nowMs = (opts.now ?? new Date()).getTime();
    if (!Number.isFinite(nowMs)) return [];

    // The grades journal is the only evidence: missing means the grader
    // has recorded no grades yet — a clean empty source, never a cell;
    // unreadable or non-file cannot prove what the accuracy was.
    let gradesText: string | null;
    let lowerBound = false;
    if (opts.gradesText !== undefined) {
      gradesText = opts.gradesText;
    } else {
      const tail = await readLedgerTail(opts.gradesPath ?? join(home, '.ashlr', 'picks', 'grades.jsonl'), PICK_ACCURACY_TAIL_BYTES);
      if (tail.state === 'missing') {
        gradesText = null;
      } else if (tail.state === 'read') {
        gradesText = tail.text;
        lowerBound = tail.truncated === true;
      } else {
        return [];
      }
    }
    if (gradesText === null) return [];

    const fold = foldPickAccuracyJournal(gradesText, nowMs);
    if (fold.inWindow === 0) return [];
    const cells = foldPickAccuracyCells(fold);
    if (cells.length === 0) return [];

    const candidates: CloudBacklogItem[] = cells.map((cell) => makeItem(
      cell.kind,
      cell.window,
      repo,
      cell.kind === 'anti-predictive'
        ? `Pick grader keeps missing merges on ${repo}`
        : `Pick grader scores stay far from realized on ${repo}`,
      accuracyPrompt(cell, fold, lowerBound),
    ));
    const limit = Math.max(0, Math.min(opts.limit ?? PICK_ACCURACY_BACKLOG_MAX_ITEMS, PICK_ACCURACY_ITEM_HARD_MAX));
    return candidates.slice(0, limit);
  } catch {
    return [];
  }
}
