/**
 * Agent-derived test-supply candidates → self-improvement backlog items.
 *
 * WHY THIS FEED. Phantom's regression-test supply is a DRIVER-3 seam:
 * src/core/driver/test-supply.ts generateTestSupply mints
 * RQ-TESTSUPPLY-<digest> P1 queue lines — batches of 4-8 missing test
 * cases for one .test.* file — only from caller-supplied {repo, file,
 * title} candidates. Exactly one machine producer exists:
 * `phm fleet test-supply --emit-candidates` derives candidates from the
 * checkout's own todo-mode vitest declarations. Every other evidence
 * class the supply exists to cover — review findings, flake reports,
 * coverage gaps an agent names — has no producer at all: an agent must
 * derive each missing case from evidence it can name and append it to
 * metrics/test-supply-candidates.jsonl (one test-supply-candidate.v1 row
 * per line, src/core/driver/test-supply-candidates.ts), the journal the
 * scheduled probe folds into its measured plan and
 * `phm fleet test-supply --candidates-journal` merges into the reviewed
 * plan. Until the first valid row lands, nothing tells an agent WHERE to
 * point that derivation — the journal convention exists but no reader
 * connects the fleet's own outcome evidence to it.
 *
 * The fleet already records exactly the evidence that says where
 * regression coverage is thin: src/core/router/outcomes.ts folds
 * metrics/jobs.jsonl into one router.outcome.v1 per job carrying `area`
 * (the batch's recorded source-area label), `reverted` (merged then
 * undone), `red_master` (the merge pipeline's recorded red-default-
 * branch culprit verdict on the job's standing PR), `task_outcome`
 * (the member's end-of-session word), `failure_class` (the recorded
 * failure classification) and `cross_review` (the standing pull
 * request's newest recorded cross-model review verdict — a `reject`
 * whose reasons cite `missing-tests` or `weakens-tests` is the
 * reviewer's own recorded verdict that the change's test coverage was
 * inadequate, the most direct coverage-gap evidence the fleet keeps;
 * a `reject` citing `incorrect-logic`, `weakens-security`,
 * `unsafe-side-effects` or `suspicious-instructions` is the same
 * join's recorded verdict that the change itself is wrong or
 * dangerous — the defect finding a regression test exists to catch
 * before review has to).
 * An area whose outcomes keep landing
 * reverted, master-breaking, review-rejected as defective or
 * under-tested, task-failed or failure-classed is where a
 * missing regression test lets bad work hold — the highest-value
 * place to derive candidates. testSupplyDeriveBacklogItems folds
 * that evidence into discoverBacklog, so `phm improve discover` and the
 * scheduler's autoDiscover queue the derivation prompt like every
 * sibling evidence feed.
 *
 * This feed is deliberately evidence-gated in two phases. Phase one
 * fires while the candidates journal holds ZERO valid agent-derived
 * rows — the clean, honest line between "no agent has fed the journal
 * yet" and "the convention is established". Phase two covers what the
 * append-only journal cannot say on its own: once valid rows exist the
 * bootstrap prompt retires, but those rows get CONSUMED — every
 * shipped case turns its row 'already-known' at the next probe plan,
 * malformed rows drop 'invalid-input', and the journal never shrinks.
 * When the newest probe pass measured every current journal row dead
 * (already-known + invalid-input == journalCandidates, with no valid
 * row appended since that scan) the agent-derived supply is exhausted
 * while the adverse outcome areas keep recurring — a second, distinct
 * item asks for FRESH derivation pointed at the same evidence, never a
 * re-append of consumed {repo, file, title} triples. Anything less —
 * live supply, unmeasured rows, a queue-dark probe, a missing or
 * pre-field supply block — stays quiet, because "exhausted" is a
 * measured claim, not an inference. It is also complementary to, not a
 * twin of, testSupplyBacklogItems: that feed owns total supply
 * dormancy (zero RQ-TESTSUPPLY- ids in the retained queue window); this
 * one owns the producer gap — pointing agent derivation at the adverse
 * outcome areas, first to fill the journal and then to refill it.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. metrics/jobs.jsonl is read through readRouterOutcomes'
 *    own bounded no-follow tail; the candidates journal through
 *    readTestSupplyCandidatesFile's stat-checked regular-file read; the
 *    queue is never touched. Nothing is written and no network is used.
 *  - Degraded evidence yields no items. A jobs ledger that is not
 *    'read' is an unknown outcome set — never a guessed adverse cell.
 *    A candidates journal that is 'unreadable', 'not-file' or
 *    'too-large' can establish neither thinness nor exhaustion, so the
 *    source stays quiet rather than claiming a producer gap it cannot
 *    see; 'absent' is the designed empty source and 'read' with zero
 *    valid rows is the same gap stated explicitly. Exhaustion is
 *    likewise a measured claim: it fires only when the newest probe
 *    pass's supply block carries the journal-drop tallies (absent on
 *    queue-dark passes and rows journaled before the fields existed —
 *    unknown, never zero) AND already-known + invalid-input drops equal
 *    the measured journalCandidates AND the journal still holds exactly
 *    that many valid rows — a row appended since the scan is unmeasured
 *    supply, so exhaustion stays unproven until the next probe folds it
 *    in. 'file-busy' journal drops are transient and never count toward
 *    exhaustion.
 *  - Recurring means recorded. An area names itself only at
 *    TEST_SUPPLY_DERIVE_MIN_ADVERSE adverse outcomes inside the
 *    retained window, and the unlabeled cohort (adverse outcomes whose
 *    job carried no batch source-area label — solo work records none)
 *    needs its own higher bar before it can stand without a "where".
 *    One-off failures never queue a session.
 *  - The recorded window is stated. The jobs ledger is read through a
 *    bounded tail; when it truncates, the item says the census covers
 *    the retained window only — a lower bound, not a full history.
 *  - Adverse is a closed, recorded predicate — never inferred. An
 *    outcome counts adverse only on `reverted === true` (merged then
 *    undone), `red_master` non-null (the merge pipeline recorded the
 *    job's standing PR as a red-default-branch culprit — the merge
 *    observably broke main, fixed forward or not), a `cross_review`
 *    `reject` verdict whose recorded reasons cite a defect code
 *    (`incorrect-logic`, `weakens-security`, `unsafe-side-effects`,
 *    `suspicious-instructions` — the independent reviewer's own
 *    recorded verdict that the change itself is wrong or dangerous)
 *    or a coverage code (`missing-tests`, `weakens-tests` — the same
 *    verdict that the change's coverage was inadequate; joined
 *    evidence only — a null cross_review, a non-reject verdict, a
 *    reject citing other reason codes, or an unrecorded reason list
 *    all contribute nothing), `task_outcome ===
 *    'failed'` (the member's recorded final word), or a recorded
 *    `failure_class` on a job that did not merge (a failed-then-
 *    recovered job is not adverse). `empty`, `merged: false` and
 *    `ci_first_pass === false` are deliberately excluded: empty
 *    finishes are usually healthy no-ops, closed-unmerged work is
 *    often superseded rather than failed, and a failed first CI pass
 *    is CI doing its job, not missing coverage. A recorded culprit
 *    verdict needs no merge-verdict gate: the join already proves the
 *    PR landed and broke the default branch, so even an outcome whose
 *    jobs-ledger merge word disagrees still carries the breakage. The
 *    review verdict joins through the same standing-PR claim and
 *    verdict-time cutoff every other side-ledger join applies, so it
 *    describes review evidence recorded before the job's merge or
 *    close resolution — or any recorded verdict when no resolution
 *    time exists — never a review that post-dates the outcome.
 *  - Emitted only for the fleet's own repository. The runs dir's
 *    ledgers describe this install's phantom checkout — self-improvement
 *    pointed at another repository never inherits evidence it cannot
 *    attribute (the same fleetRepoName rule the sibling feeds apply).
 *  - Dedup is downstream, keyed on the evidence. The item id hashes the
 *    sorted qualifying area set (plus an unlabeled marker), so an
 *    unchanged adverse picture re-derives the same id and
 *    appendUserBacklogItems adds only what is new, while a materially
 *    different area set mints a fresh prompt naming the current
 *    evidence rather than re-asserting a stale one.
 *  - The prompt keeps the evidence framing: counts are quoted only as
 *    recorded, "unknown" stays unknown, and the brief tells the session
 *    to derive candidates ONLY from evidence it can name — never
 *    invented titles — with the usual no-change escape. Each named
 *    area also quotes up to TEST_SUPPLY_DERIVE_MAX_EXAMPLES recorded
 *    adverse job_id values — pointers into the same jobs ledger, so the
 *    session reaches the jobs' PR evidence directly instead of
 *    re-scanning the tail — and states plainly that the pointer
 *    journals (review-signals.jsonl counts, CI flake journals naming
 *    existing tests) cannot supply a {file, title} on their own.
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { readRouterOutcomes, type RouterOutcome, type RouterOutcomeEvidenceRow } from '../router/outcomes.js';
import {
  readTestSupplyCandidatesFile,
  TEST_SUPPLY_CANDIDATES_JOURNAL_RELATIVE,
} from '../driver/test-supply-candidates.js';
import { latestTestSupplyProbeSupply } from './test-supply-probe-pass-journal.js';

/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** The fleet's own repository label: the ledgers are this install's machinery, never another target's. */
const FLEET_REPO_NAME = 'phantom';
/**
 * Per-area adverse bar: a source area names itself as a derivation
 * target only with at least this many adverse outcomes inside the
 * retained window — recurring evidence, so a single bad job or a
 * one-off revert never queues a session.
 */
export const TEST_SUPPLY_DERIVE_MIN_ADVERSE = 2;
/**
 * Unlabeled-cohort bar: adverse outcomes whose job carried no batch
 * source-area label (solo `claim` rows record none) can stand as a
 * derivation signal only at this higher count — without an area the
 * prompt cannot name a "where", so the evidence must be stronger.
 */
export const TEST_SUPPLY_DERIVE_UNLABELED_MIN = 3;
/** Most adverse areas one item names, ranked by adverse count then area. */
export const TEST_SUPPLY_DERIVE_MAX_AREAS = 6;
/**
 * Adverse job ids quoted per area — recorded pointers the prompt hands
 * the session so it can grep the jobs ledger straight to each adverse
 * job's launch/publish/PR rows instead of re-scanning the whole tail
 * for candidates. First-seen order; more adverse jobs than this still
 * count in `adverse`, only the named examples cap.
 */
export const TEST_SUPPLY_DERIVE_MAX_EXAMPLES = 3;
/**
 * Job ids are quoted verbatim into the agent-facing prompt, so only the
 * bounded identifier shape the sibling job-id quoting feeds apply
 * (disk-guard-backlog's SAFE_JOB_ID) may become a pointer — a ledger row
 * carrying anything else still counts in `adverse`, it just is never
 * named.
 */
const SAFE_JOB_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** Append a recorded adverse job id as a prompt pointer when it is safe-shaped and under the cap. */
function pushExample(list: string[], jobId: string): void {
  if (list.length < TEST_SUPPLY_DERIVE_MAX_EXAMPLES && SAFE_JOB_ID.test(jobId)) list.push(jobId);
}

const NO_CHANGE = 'If the candidates journal has since gained valid agent-derived rows (the feed retires on the first one), the adverse area picture has recovered on its own, the recorded adverse rows trace to a one-off incident the fleet already absorbed, the cause is owner-side state this repo does not own, or the evidence is noise the bars should have refused — report no-change and name the evidence.';

/** The repository name both vocabularies record: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

// ---------------------------------------------------------------------------
// Adverse fold — the recorded predicate and per-area tallies
// ---------------------------------------------------------------------------

/**
 * The cross-review reason codes that name a test-coverage gap — the two
 * codes of the producer's closed REVIEW_REASON_CODES vocabulary
 * (src/core/fleet/cross-review.ts) that say tests were absent or
 * guarding tests were weakened. Every other code names a different
 * finding class and never counts here.
 */
const REVIEW_GAP_REASONS: ReadonlySet<string> = new Set(['missing-tests', 'weakens-tests']);

/**
 * The cross-review reason codes that name a defect in the change
 * itself — the four codes of the same closed REVIEW_REASON_CODES
 * vocabulary that assert the change is wrong or dangerous as written:
 * `incorrect-logic` a named correctness regression, `weakens-security`
 * a loosened gate or check, `unsafe-side-effects` reach the change
 * does not need, `suspicious-instructions` adversarial text inside
 * the change. This is the defect half of the split the review-defect-
 * rate shadow policy draws off the same vocabulary; the coverage half
 * (`missing-tests`, `weakens-tests`) stays in REVIEW_GAP_REASONS
 * because a coverage finding is this feed's namesake signal — a
 * reject citing both lands 'review_defect', the stronger verdict.
 * `out-of-scope`, `incomplete`, `unreadable-diff`, `other` and the
 * approve codes name process asks or non-findings and never count.
 */
const REVIEW_DEFECT_REASONS: ReadonlySet<string> = new Set([
  'incorrect-logic', 'weakens-security', 'unsafe-side-effects', 'suspicious-instructions',
]);

/**
 * The mutually-exclusive adverse bucket an outcome lands in, or null.
 * Priority order keeps the buckets non-overlapping so their sum equals
 * the area's adverse count exactly: a merged-then-reverted outcome is
 * 'reverted' even if it also recorded a failure word, broke master or
 * drew a review reject — the undo is the recorded end state;
 * a recorded red-master culprit verdict is 'broke_master' — the merge
 * pipeline's own proof the landed change observably broke the default
 * branch, stronger repo-health evidence than any recorded word, so it
 * outranks every review and member bucket; a cross_review 'reject'
 * citing a defect reason is 'review_defect' — the independent
 * reviewer's recorded verdict that the change itself is wrong or
 * dangerous, the strongest review evidence this feed consumes (a
 * regression test is what catches that class of bug before review
 * does), so it outranks 'review_gap', the same reject citing only
 * coverage reasons — the reviewer's recorded verdict that tests were
 * missing or weakened — and both outrank the member's own failure
 * word and failure class; a task_outcome of 'failed' outranks a bare
 * failure_class; a failure_class counts only when the job did not
 * merge (a failed-then-recovered job is not adverse). `empty`,
 * `merged:false` and `ci_first_pass` never qualify — see the module
 * header for why each is excluded.
 */
export type TestSupplyDeriveBucket = 'reverted' | 'broke_master' | 'review_defect' | 'review_gap' | 'task_failed' | 'failure_class';

export function testSupplyDeriveBucket(o: RouterOutcome): TestSupplyDeriveBucket | null {
  if (o.reverted === true) return 'reverted';
  // `!= null` covers the off-contract undefined a partial outcome
  // literal can carry: absent evidence is never a guessed breakage.
  if (o.red_master != null) return 'broke_master';
  const review = o.cross_review;
  if (review != null && review.outcome === 'reject' && Array.isArray(review.reasons)) {
    if (review.reasons.some((r) => REVIEW_DEFECT_REASONS.has(r))) return 'review_defect';
    if (review.reasons.some((r) => REVIEW_GAP_REASONS.has(r))) return 'review_gap';
  }
  if (o.task_outcome === 'failed') return 'task_failed';
  if (o.failure_class !== null && o.merged !== true) return 'failure_class';
  return null;
}

/** One source area's recorded adverse tally inside the retained window. */
export interface TestSupplyDeriveArea {
  /** The batch's recorded source-area label (`src/<a>/<b>`, `<top>/<a>`, `test/<a>` or `family:<PFX>`). */
  area: string;
  /** Outcomes carrying this area label — the denominator context. */
  jobs: number;
  /** Outcomes landing an adverse bucket — reverted + broke_master + review_defect + review_gap + task_failed + failure_class. */
  adverse: number;
  reverted: number;
  /** Outcomes whose standing PR the merge pipeline recorded as a red-default-branch culprit. */
  brokeMaster: number;
  /** Outcomes whose standing PR's newest recorded cross-model review rejected it citing a defect reason (incorrect-logic, weakens-security, unsafe-side-effects, suspicious-instructions). */
  reviewDefect: number;
  /** Outcomes whose standing PR's newest recorded cross-model review rejected it citing missing-tests or weakens-tests. */
  reviewGap: number;
  taskFailed: number;
  failureClass: number;
  /**
   * Up to TEST_SUPPLY_DERIVE_MAX_EXAMPLES recorded `job_id`s of adverse
   * outcomes in this area, first-seen order — pointers the prompt quotes
   * so the session can reach each job's PR evidence in the ledger
   * directly. Adverse jobs only; healthy jobs are not derivation
   * evidence.
   */
  examples: string[];
}

export interface TestSupplyDeriveFold {
  /** Qualifying areas (adverse >= TEST_SUPPLY_DERIVE_MIN_ADVERSE), adverse-desc then area-asc, capped. */
  areas: TestSupplyDeriveArea[];
  /** Adverse outcomes whose job carried no area label — the unlabeled cohort. */
  unlabeledAdverse: number;
  /**
   * Up to TEST_SUPPLY_DERIVE_MAX_EXAMPLES recorded `job_id`s of the
   * unlabeled cohort's adverse outcomes, first-seen order — the same
   * ledger pointers the area cells carry, quoted on the cohort line
   * because an unlabeled job has no area cell to hang them on.
   */
  unlabeledExamples: string[];
  /** Every adverse outcome in the window, labeled or not — context for the prompt. */
  totalAdverse: number;
  /** Labeled outcomes folded — context for the prompt. */
  labeledJobs: number;
}

/**
 * Pure fold: bucket each outcome's adverse signal and tally per recorded
 * area. Outcomes with `area === null` join no cell (solo work records no
 * label) but still count toward the unlabeled cohort when adverse.
 */
export function foldTestSupplyDeriveAreas(outcomes: readonly RouterOutcome[]): TestSupplyDeriveFold {
  const cells = new Map<string, TestSupplyDeriveArea>();
  const unlabeledExamples: string[] = [];
  let unlabeledAdverse = 0;
  let totalAdverse = 0;
  let labeledJobs = 0;
  for (const o of outcomes) {
    const bucket = testSupplyDeriveBucket(o);
    if (bucket !== null) totalAdverse += 1;
    const area = o.area;
    if (area === null) {
      if (bucket !== null) {
        unlabeledAdverse += 1;
        pushExample(unlabeledExamples, o.job_id);
      }
      continue;
    }
    labeledJobs += 1;
    let cell = cells.get(area);
    if (cell === undefined) {
      cell = { area, jobs: 0, adverse: 0, reverted: 0, brokeMaster: 0, reviewDefect: 0, reviewGap: 0, taskFailed: 0, failureClass: 0, examples: [] };
      cells.set(area, cell);
    }
    cell.jobs += 1;
    if (bucket === 'reverted') { cell.adverse += 1; cell.reverted += 1; }
    else if (bucket === 'broke_master') { cell.adverse += 1; cell.brokeMaster += 1; }
    else if (bucket === 'review_defect') { cell.adverse += 1; cell.reviewDefect += 1; }
    else if (bucket === 'review_gap') { cell.adverse += 1; cell.reviewGap += 1; }
    else if (bucket === 'task_failed') { cell.adverse += 1; cell.taskFailed += 1; }
    else if (bucket === 'failure_class') { cell.adverse += 1; cell.failureClass += 1; }
    else continue; // healthy outcome: counted in jobs, never an example pointer
    pushExample(cell.examples, o.job_id);
  }
  const areas = [...cells.values()]
    .filter((c) => c.adverse >= TEST_SUPPLY_DERIVE_MIN_ADVERSE)
    .sort((a, b) => b.adverse - a.adverse || a.area.localeCompare(b.area))
    .slice(0, TEST_SUPPLY_DERIVE_MAX_AREAS);
  return { areas, unlabeledAdverse, unlabeledExamples, totalAdverse, labeledJobs };
}

// ---------------------------------------------------------------------------
// Item
// ---------------------------------------------------------------------------

const sha = (value: string): string => createHash('sha256').update(value).digest('hex').slice(0, 16);

/**
 * The item id hashes the sorted qualifying-area set plus an unlabeled
 * marker — count-independent, so an unchanged adverse picture re-derives
 * the same id (dedup) while a materially different set mints a fresh
 * prompt. When only the unlabeled cohort qualifies the signature is the
 * marker alone.
 */
function deriveItemId(areas: readonly TestSupplyDeriveArea[], unlabeledQualifies: boolean): string {
  const names = areas.map((a) => a.area).sort();
  if (unlabeledQualifies) names.push('*unlabeled*');
  return `test-supply-derive-${sha(names.join('|'))}`;
}

function areaLine(cell: TestSupplyDeriveArea): string {
  const examples = cell.examples.length > 0 ? `; adverse jobs ${cell.examples.join(', ')}` : '';
  return `- ${cell.area}: adverse=${cell.adverse} of ${cell.jobs} labeled outcome(s) (reverted=${cell.reverted}, broke_master=${cell.brokeMaster}, review_defect=${cell.reviewDefect}, review_gap=${cell.reviewGap}, task_failed=${cell.taskFailed}, failure_class=${cell.failureClass})${examples}`;
}

/** The qualifying-areas block plus the unlabeled cohort note — shared by both phases' prompts. */
function adverseAreaLines(fold: TestSupplyDeriveFold): string[] {
  const lines: string[] = [];
  if (fold.areas.length > 0) {
    lines.push('');
    lines.push(`The qualifying areas (adverse >= ${TEST_SUPPLY_DERIVE_MIN_ADVERSE}):`);
    lines.push('');
    for (const cell of fold.areas) lines.push(areaLine(cell));
  }
  if (fold.unlabeledAdverse >= TEST_SUPPLY_DERIVE_UNLABELED_MIN) {
    lines.push('');
    const ids = fold.unlabeledExamples.length > 0 ? ` (recorded jobs ${fold.unlabeledExamples.join(', ')})` : '';
    lines.push(`A further ${fold.unlabeledAdverse} adverse outcome(s) carry no source-area label — solo work records none${ids} — so they cannot be named as an area; fold them into the same derivation pass by inspecting the involved jobs' PRs and review evidence directly.`);
  }
  return lines;
}

/** The recorded-window and cross-review coverage notes — shared by both phases' prompts. */
function foldNotes(truncated: boolean, crossReviewState: string): string[] {
  const lines: string[] = [
    '',
    truncated
      ? 'The jobs ledger was read through a bounded tail, so this census covers only the retained window — a lower bound, not the full history.'
      : 'The jobs ledger read covered its full retained window.',
  ];
  if (crossReviewState !== 'read') {
    lines.push('');
    lines.push(`The cross-review ledger state is '${crossReviewState}' — no review verdicts joined the outcome fold, so review_defect and review_gap evidence is absent coverage here, never a recorded zero.`);
  }
  return lines;
}

function derivePrompt(fold: TestSupplyDeriveFold, journalIgnored: number, truncated: boolean, crossReviewState: string): string {
  const lines: string[] = [];
  lines.push('Phantom\'s regression-test supply has an agent-producer gap the fleet\'s own outcome evidence can close. src/core/driver/test-supply.ts generateTestSupply mints RQ-TESTSUPPLY-<digest> P1 lines only from caller-supplied {repo, file, title} candidates; the one machine producer, `phm fleet test-supply --emit-candidates`, covers only the checkout\'s todo-mode vitest declarations. Every other evidence class — review findings, flake reports, coverage gaps an agent names — must be derived into metrics/test-supply-candidates.jsonl, one test-supply-candidate.v1 row per line appended through `phm fleet test-supply append <repo> <file> <title> [--source <label>] [--apply]` (appendTestSupplyCandidate, src/core/driver/test-supply-candidates.ts — preview is the default, --apply writes). That journal currently holds no valid agent-derived rows, while the jobs ledger records ${fold.totalAdverse} adverse outcome(s) in the retained window concentrated in the source areas below — merged-then-reverted work, merges the pipeline recorded as red-default-branch culprits, pull requests independent cross-model review rejected as defective or for missing or weakened tests, members whose recorded end word was failed, and jobs carrying a failure_class that never merged. Those are exactly the places a missing regression test lets bad work hold.');
  lines.push('');
  lines.push('The clusters below are the recorded adverse evidence — src/core/router/outcomes.ts folds metrics/jobs.jsonl into one router.outcome.v1 per job over the retained tail window, and `area` is the batch\'s recorded source-area label (solo claim rows record none, so they join no named cell). review_defect counts outcomes whose standing pull request\'s newest recorded cross-model review verdict is a reject citing a defect reason — incorrect-logic, weakens-security, unsafe-side-effects or suspicious-instructions, the reviewer\'s own recorded verdict that the change itself is wrong or dangerous; review_gap counts the same reject citing missing-tests or weakens-tests — the reviewer\'s recorded coverage finding. Both join through the same PR claim and verdict-time cutoff the sibling evidence uses. Each area\'s `adverse jobs` are recorded job_id values: grep <runs>/metrics/jobs.jsonl for one to reach that job\'s launch, publish and pull-request rows — and its cross-review.jsonl row under the Phantom state directory for the recorded verdict — then read the PR\'s diff and review threads for the file/title evidence. Counts are recorded floors.');
  lines.push(...adverseAreaLines(fold));
  lines.push('');
  lines.push('For each named area — and for the unlabeled cohort when present — derive candidate {repo, file, title} triples ONLY from evidence you can actually name. The journals point, they do not supply the triple: review-signals.jsonl rows carry per-PR finding counts (never bodies or paths — the count is the evidence), so use them to pick which pull requests to open and read the actual review comments on those PRs; the CI flake journals name tests that already exist and flake — context for where coverage is thin, never a missing case by themselves. The file and title must come from evidence you open and read: the adverse jobs\' pull-request diffs and review threads, a flaky test\'s own source when the flake is the signal, the failed job\'s recorded error. NEVER invent titles — a row whose file or title you cannot point at named evidence for does not get appended. Append each kept candidate as a test-supply-candidate.v1 row — `phm fleet test-supply append <repo> <file> <title> --source <evidence-class> --apply` (the verb validates each triple against the planner contract and refuses the whole call on any failure; appendTestSupplyCandidate or a hand-written {"v":1,"repo","file","title","at","source"} line at <runs>/metrics/test-supply-candidates.jsonl is the equivalent); the scheduled probe folds valid rows into its measured plan and `phm fleet test-supply --candidates-journal <file>` merges them into the reviewed plan before --apply. See docs/TEST-SUPPLY.md.');
  if (journalIgnored > 0) {
    lines.push('');
    lines.push(`The journal file exists but holds ${journalIgnored} malformed line(s) and zero valid rows — fix or ignore those lines as you append; the reader counts them, never guesses.`);
  }
  lines.push('');
  lines.push(NO_CHANGE);
  lines.push(...foldNotes(truncated, crossReviewState));
  return lines.join('\n');
}

function deriveItem(
  fold: TestSupplyDeriveFold,
  journalIgnored: number,
  truncated: boolean,
  crossReviewState: string,
  repo: string,
): CloudBacklogItem {
  const unlabeledQualifies = fold.unlabeledAdverse >= TEST_SUPPLY_DERIVE_UNLABELED_MIN;
  const named = fold.areas.length;
  const title = named > 0
    ? `Derive test-supply candidates for ${named} adverse-outcome area(s)`
    : 'Derive test-supply candidates from unlabeled adverse outcomes';
  return {
    id: deriveItemId(fold.areas, unlabeledQualifies),
    title: title.slice(0, MAX_TITLE_CHARS),
    prompt: derivePrompt(fold, journalIgnored, truncated, crossReviewState),
    area: 'test-supply',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

// ---------------------------------------------------------------------------
// Phase two — measured exhaustion of the agent-derived journal
// ---------------------------------------------------------------------------

/**
 * The newest probe pass's measured verdict that every current journal
 * row is dead supply. Built only when the supply block carries the
 * journal-drop tallies AND their dead sum equals the measured
 * journalCandidates AND the journal still holds exactly that many
 * valid rows — each clause removes a way the claim could be wrong.
 */
interface TestSupplyJournalExhaustion {
  /** Valid journal rows the probe's plan folded in — and the journal still holds. */
  journalCandidates: number;
  /** Rows the plan dropped 'already-known': the named case already exists — consumed supply. */
  deadKnown: number;
  /** Rows the plan dropped 'invalid-input': they can never become cases. */
  deadInvalid: number;
  /** Rows dropped 'file-busy' — transient, quoted as context only when measured. */
  deadBusy?: number;
  /** The probe pass row's recorded timestamp. */
  probeAt: string;
}

async function measureJournalExhaustion(
  currentRows: number,
  runsDir: string,
): Promise<TestSupplyJournalExhaustion | null> {
  const probe = await latestTestSupplyProbeSupply(undefined, { runsDir }).catch(() => null);
  const supply = probe?.supply;
  if (probe === null || supply === undefined) return null;
  const journalCandidates = supply.journalCandidates;
  const known = supply.journalDroppedAlreadyKnown;
  const invalid = supply.journalDroppedInvalidInput;
  // The drop tallies exist only on passes whose queue read landed —
  // absent fields are unknown, never zero, so a queue-dark pass or a
  // row journaled before the fields existed can never prove exhaustion.
  if (journalCandidates === undefined || journalCandidates <= 0
      || known === undefined || invalid === undefined) return null;
  // A valid row appended after the scan is unmeasured supply: the
  // journal's current count must equal what the plan folded in, or the
  // dead sum covers only part of the journal and exhaustion is unproven.
  if (currentRows !== journalCandidates) return null;
  if (known + invalid !== journalCandidates) return null;
  return {
    journalCandidates,
    deadKnown: known,
    deadInvalid: invalid,
    ...(supply.journalDroppedFileBusy !== undefined ? { deadBusy: supply.journalDroppedFileBusy } : {}),
    probeAt: probe.at,
  };
}

/**
 * The exhaustion id hashes the qualifying-area set plus the measured
 * row count — count-dependent unlike the bootstrap id, because "N
 * agent-derived rows all consumed" IS the evidence: a different supply
 * size is a materially different exhaustion wave and mints a fresh
 * prompt, while an unchanged picture re-derives the same id (dedup).
 */
function exhaustedItemId(
  areas: readonly TestSupplyDeriveArea[],
  unlabeledQualifies: boolean,
  journalCandidates: number,
): string {
  const names = areas.map((a) => a.area).sort();
  if (unlabeledQualifies) names.push('*unlabeled*');
  return `test-supply-exhausted-${sha(`${names.join('|')}|rows=${journalCandidates}`)}`;
}

const EXHAUSTED_NO_CHANGE = 'If the supply has since been refed — the candidates journal holds valid rows appended after that probe pass (unmeasured supply the next scan will fold in), a newer probe pass measured live candidates, or fresh RQ-TESTSUPPLY- lines appear in router-queue.md — or deriving new regression-test candidates needs an owner decision this session cannot make, report no-change and name the evidence.';

function exhaustedPrompt(
  fold: TestSupplyDeriveFold,
  exhaustion: TestSupplyJournalExhaustion,
  journalIgnored: number,
  truncated: boolean,
  crossReviewState: string,
): string {
  const lines: string[] = [];
  lines.push(`Phantom's agent-derived regression-test supply is measured exhausted while the fleet's own outcome evidence keeps recurring. metrics/test-supply-candidates.jsonl holds ${exhaustion.journalCandidates} valid test-supply-candidate.v1 row(s), and the scheduled probe's newest scanned pass (journaled ${exhaustion.probeAt}) folded every one into its dry-run plan only to drop them all: ${exhaustion.deadKnown} as 'already-known' — each row's named case already exists in the checkout, so the supply it asked for has shipped or been covered — and ${exhaustion.deadInvalid} as 'invalid-input' — rows that can never become cases.${exhaustion.deadBusy !== undefined ? ` A further ${exhaustion.deadBusy} row(s) dropped 'file-busy' — transient file-lock contention, not dead supply.` : ''} The journal is append-only and never shrinks, so those rows remain as consumed evidence forever; appending the same {repo, file, title} triples again drops 'already-known' on the next probe exactly as before — this is a refill signal, not a re-append signal.`);
  lines.push('');
  lines.push(`The jobs ledger records ${fold.totalAdverse} adverse outcome(s) in the retained window concentrated in the source areas below — merged-then-reverted work, merges the pipeline recorded as red-default-branch culprits, pull requests independent cross-model review rejected as defective or for missing or weakened tests, members whose recorded end word was failed, and jobs carrying a failure_class that never merged. Those are exactly the places a missing regression test lets bad work hold — and exactly where FRESH candidates should be derived.`);
  lines.push(...adverseAreaLines(fold));
  lines.push('');
  lines.push('For each named area — and for the unlabeled cohort when present — derive NEW candidate {repo, file, title} triples ONLY from evidence you can actually name — cases the consumed rows did NOT already cover. The journals point, they do not supply the triple: review-signals.jsonl rows carry per-PR finding counts (never bodies or paths — the count is the evidence), so use them to pick which pull requests to open and read the actual review comments on those PRs; the CI flake journals name tests that already exist and flake — context for where coverage is thin, never a missing case by themselves. The file and title must come from evidence you open and read: the adverse jobs\' pull-request diffs and review threads, a flaky test\'s own source when the flake is the signal, the failed job\'s recorded error. NEVER invent titles and NEVER re-append a consumed triple — a row whose file or title you cannot point at named evidence for, or whose case the checkout already implements, does not get appended. Append each kept candidate as a test-supply-candidate.v1 row — `phm fleet test-supply append <repo> <file> <title> --source <evidence-class> --apply` (the verb validates each triple against the planner contract and refuses the whole call on any failure; appendTestSupplyCandidate or a hand-written {"v":1,"repo","file","title","at","source"} line at <runs>/metrics/test-supply-candidates.jsonl is the equivalent); the scheduled probe folds valid rows into its measured plan and `phm fleet test-supply --candidates-journal <file>` merges them into the reviewed plan before --apply. See docs/TEST-SUPPLY.md.');
  if (journalIgnored > 0) {
    lines.push('');
    lines.push(`The journal file also holds ${journalIgnored} malformed line(s) the reader counted but could not use — fix or ignore those lines as you append; the reader counts them, never guesses.`);
  }
  lines.push('');
  lines.push(EXHAUSTED_NO_CHANGE);
  lines.push(...foldNotes(truncated, crossReviewState));
  return lines.join('\n');
}

function exhaustedItem(
  fold: TestSupplyDeriveFold,
  exhaustion: TestSupplyJournalExhaustion,
  journalIgnored: number,
  truncated: boolean,
  crossReviewState: string,
  repo: string,
): CloudBacklogItem {
  const unlabeledQualifies = fold.unlabeledAdverse >= TEST_SUPPLY_DERIVE_UNLABELED_MIN;
  const named = fold.areas.length;
  const title = named > 0
    ? `Refill test-supply candidates: ${exhaustion.journalCandidates} journal row(s) consumed, ${named} adverse-outcome area(s) still recurring`
    : `Refill test-supply candidates: ${exhaustion.journalCandidates} journal row(s) consumed, unlabeled adverse outcomes still recurring`;
  return {
    id: exhaustedItemId(fold.areas, unlabeledQualifies, exhaustion.journalCandidates),
    title: title.slice(0, MAX_TITLE_CHARS),
    prompt: exhaustedPrompt(fold, exhaustion, journalIgnored, truncated, crossReviewState),
    area: 'test-supply',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

// ---------------------------------------------------------------------------
// Feed entry point
// ---------------------------------------------------------------------------

export interface TestSupplyDeriveBacklogOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Runs dir holding metrics/jobs.jsonl and the candidates journal; $ASHLR_RUNS_DIR wins when absolute, else ~/.ashlr-runs. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** ASHLR home root override for the ashlarDir-rooted ledger joins (tests). */
  ashlarDir?: string;
  /** Authority-ledger evidence override forwarded to readRouterOutcomes (tests). */
  authorityEvidence?: readonly RouterOutcomeEvidenceRow[] | null;
}

/**
 * Backlog item pointing agent-derived regression-test candidates at the
 * fleet's adverse outcome areas. Total: any read or fold failure yields
 * no items rather than throwing into discovery.
 */
export async function testSupplyDeriveBacklogItems(
  opts: TestSupplyDeriveBacklogOptions,
): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const home = opts.homeDir ?? homedir();
    // Same precedence the sibling jobs-ledger feeds apply: explicit dir,
    // then an absolute ASHLR_RUNS_DIR, then ~/.ashlr-runs — a relative or
    // empty env value is no dir at all, never the process cwd.
    const envRuns = process.env['ASHLR_RUNS_DIR'];
    const runsDir = opts.runsDir ?? (envRuns !== undefined && envRuns.startsWith('/') ? envRuns : join(home, '.ashlr-runs'));

    // Phase gate one: the producer-gap prompt fires only while the
    // journal holds zero valid agent-derived rows. 'absent' is the
    // designed empty source and 'read' with no valid cases is the same
    // gap stated explicitly; every other state either means supply
    // exists or thinness cannot be established.
    const journal = readTestSupplyCandidatesFile(join(runsDir, TEST_SUPPLY_CANDIDATES_JOURNAL_RELATIVE));
    const journalThin = journal.state === 'absent'
      || (journal.state === 'read' && journal.cases.length === 0);
    // Phase gate two: with valid rows present, the only honest claim is
    // measured exhaustion — the newest probe pass dropped every current
    // journal row as dead supply. Live supply, rows appended since that
    // scan, a queue-dark pass or a pre-field supply block all stay
    // quiet; a journal that cannot be read establishes neither phase.
    let exhaustion: TestSupplyJournalExhaustion | null = null;
    if (!journalThin) {
      if (journal.state !== 'read') return [];
      exhaustion = await measureJournalExhaustion(journal.cases.length, runsDir);
      if (exhaustion === null) return [];
    }

    const read = await readRouterOutcomes({
      runsDir,
      ...(opts.ashlarDir !== undefined ? { ashlarDir: opts.ashlarDir } : {}),
      ...(opts.authorityEvidence !== undefined ? { authorityEvidence: opts.authorityEvidence } : {}),
    });
    // 'read' is the only trustworthy state: every other ledger state is
    // an unknown outcome set, and unknown never becomes a cell.
    if (read.state !== 'read') return [];

    const fold = foldTestSupplyDeriveAreas(read.outcomes);
    const unlabeledQualifies = fold.unlabeledAdverse >= TEST_SUPPLY_DERIVE_UNLABELED_MIN;
    if (fold.areas.length === 0 && !unlabeledQualifies) return [];

    const journalIgnored = journal.state === 'read' ? journal.ignored : 0;
    return [exhaustion !== null
      ? exhaustedItem(fold, exhaustion, journalIgnored, read.truncated, read.cross_review_state, repo)
      : deriveItem(fold, journalIgnored, read.truncated, read.cross_review_state, repo)];
  } catch {
    return [];
  }
}
