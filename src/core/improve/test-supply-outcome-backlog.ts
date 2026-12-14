/**
 * Test-supply delivery outcomes → self-improvement backlog items.
 *
 * WHY THIS FEED. Phantom's regression-test supply is a DRIVER-3 seam:
 * src/core/driver/test-supply.ts planTestSupply mints
 * RQ-TESTSUPPLY-<digest> P1 queue lines — batches of 4-8 missing test
 * cases for one .test.* file — the scheduled probe
 * (src/core/driver/test-supply-probe.ts) dry-runs and, only while
 * foundry.testSupplyApply arms it, persists them, and three sibling
 * feeds watch the supply side: testSupplyBacklogItems fires while the
 * retained queue window holds zero RQ-TESTSUPPLY- ids (starvation),
 * testSupplyDeriveBacklogItems points agents at adverse outcome areas
 * while the candidates journal holds zero valid rows (producer gap —
 * and it retires permanently on the first appended row), and
 * testSupplyProbePassBacklogItems watches the probe's own pass health.
 *
 * What none of them measures is DELIVERY: once RQ-TESTSUPPLY- jobs are
 * minted, claimed and run, their outcomes land in metrics/jobs.jsonl
 * like every other job — but no reader ever asked whether the minted
 * supply actually shipped tests. A pipeline whose queued batches keep
 * finishing empty (the agent found nothing to add), failing, closing
 * unmerged or coming back reverted is burning dispatch capacity on
 * regression coverage that never lands, and every supply-side feed
 * reads healthy the whole time: ids exist in the queue, the probe
 * plans fine, agents keep appending candidates. testSupplyOutcome
 * BacklogItems folds the retained router.outcome.v1 window for
 * RQ-TESTSUPPLY-* job ids into delivery tallies and emits one item
 * while adverse delivery recurs — the missing close of the loop.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. readRouterOutcomes applies its own bounded no-follow
 *    tail reads across the jobs ledger and its side ledgers; nothing
 *    is written and no network is touched. A missing jobs ledger is
 *    the honest empty source; every other ledger state is an unknown
 *    outcome set — unknown never becomes a tally.
 *  - The job id is the minted shape only. An outcome joins the fold
 *    when its job_id matches the planner's emitted id —
 *    `RQ-TESTSUPPLY-` plus the bounded uppercase identifier charset —
 *    never a prefix guess on unrelated work. Outcomes for every other
 *    job contribute nothing.
 *  - 'unknown' never counts. `evidenced` counts only outcomes carrying
 *    a recorded delivery verdict — a merge verdict, a revert, a
 *    red-master incident, a task word, a failure class, an empty
 *    finish, an unmerged close or a skip-gate decline; a job whose
 *    retained window shows only claim/launch rows is `pending`, the
 *    same coverage floor the sibling jobs tally reports, never a
 *    guessed delivery.
 *  - Adverse is a closed, recorded predicate — never inferred. An
 *    outcome counts adverse only on `reverted === true` (merged then
 *    undone), `red_master` non-null (the merge pipeline recorded the
 *    job's standing PR as a red-default-branch culprit),
 *    `task_outcome === 'failed'` (the member's recorded final word), a
 *    recorded `failure_class` on a job that did not merge (a
 *    failed-then-recovered job delivered — `merged === true` resolves
 *    `held` before the failure signals are read), or `empty === true`
 *    (the finish row recorded no diff — for a test-supply job that is
 *    non-delivery unless the named cases already existed, which the
 *    prompt says to check rather than assumes). `merged === false`
 *    alone is `closed_unmerged` — often superseded rather than failed,
 *    the same exclusion the derive feed applies — and `skipped ===
 *    true` is a skip-gate decline, supply waste the prompt names but
 *    the adverse count does not carry.
 *  - Recurring means recorded. The item emits only with at least
 *    TEST_SUPPLY_OUTCOME_MIN_EVIDENCED evidenced outcomes, at least
 *    TEST_SUPPLY_OUTCOME_MIN_ADVERSE adverse ones, and adverse at
 *    least half of evidenced — the sibling feeds' recurring-AND-
 *    predominant bar, so one bad batch or a mostly-healthy pipeline
 *    never queues a session.
 *  - The recorded window is stated. The outcome fold reads bounded
 *    tails; when the jobs tail truncates, the item says every quoted
 *    count is a recorded floor, not a total.
 *  - Emitted only for the fleet's own repository. The runs dir's
 *    ledgers describe this install's phantom checkout — self-improvement
 *    pointed at another repository never inherits evidence it cannot
 *    attribute (the same fleetRepoName rule the sibling feeds apply).
 *  - Dedup is downstream, keyed on the failure-mode set. The item id
 *    hashes the sorted adverse bucket names — never counts, job ids or
 *    timestamps — so an unchanged adverse picture re-derives the same
 *    id while the pipeline stays broken, a recovered pipeline simply
 *    stops re-adding, and a materially different failure mode mints a
 *    fresh prompt naming it.
 *  - Every emitted prompt keeps the evidence framing: tallies quote
 *    only recorded values with their denominators, the reproduce
 *    command is named, degraded side ledgers are called out, and the
 *    brief names the usual no-change escape.
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import {
  readRouterOutcomes,
  type RouterOutcome,
  type RouterOutcomeEvidenceRow,
  type RouterOutcomeRead,
} from '../router/outcomes.js';

/**
 * Evidenced-outcome bar: the item emits only once at least this many
 * RQ-TESTSUPPLY outcomes carry a recorded delivery verdict — below it a
 * couple of jobs cannot establish a pipeline pattern, the same
 * minimum-known convention the sibling outcome feeds apply.
 */
export const TEST_SUPPLY_OUTCOME_MIN_EVIDENCED = 4;
/**
 * Adverse bar: at least this many evidenced outcomes must land an
 * adverse bucket — recurring, so a single failed or reverted supply
 * job never queues a session.
 */
export const TEST_SUPPLY_OUTCOME_MIN_ADVERSE = 2;
/**
 * Adverse job ids quoted in the prompt — recorded pointers the session
 * greps straight to each job's ledger rows. First-seen order; more
 * adverse jobs than this still count in `adverse`, only the named
 * examples cap.
 */
export const TEST_SUPPLY_OUTCOME_MAX_EXAMPLES = 3;
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** The fleet's own repository label: outcome evidence is this install's machinery, never another target's. */
const FLEET_REPO_NAME = 'phantom';
/**
 * Job ids are quoted verbatim into the agent-facing prompt, so only the
 * bounded identifier shape the sibling job-id quoting feeds apply may
 * become a pointer — a ledger row carrying anything else still counts
 * in the tallies, it just is never named.
 */
const SAFE_JOB_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/**
 * The minted supply id: planTestSupply emits `RQ-TESTSUPPLY-` plus a
 * 16-char uppercase sha256 digest; the bounded charset also admits a
 * future generation suffix without matching unrelated work.
 */
const TEST_SUPPLY_JOB_ID = /^RQ-TESTSUPPLY-[A-Z0-9][A-Z0-9-]{0,62}$/;

const sha = (value: string): string => createHash('sha256').update(value).digest('hex').slice(0, 16);

// ---------------------------------------------------------------------------
// Delivery fold — the recorded verdict buckets and per-outcome tallies
// ---------------------------------------------------------------------------

/**
 * The mutually-exclusive delivery bucket an outcome lands in, or null
 * when the job is not a minted test-supply job. Priority order keeps the
 * buckets non-overlapping so `adverse` equals the adverse-bucket sum
 * exactly: a recorded revert is the end state even when the job also
 * recorded breakage or failure words; a recorded red-master culprit
 * verdict is merge-pipeline proof and outranks the member's own words;
 * `merged === true` resolves `held` before the attempt-level signals —
 * a failed-then-recovered job delivered. On unmerged outcomes the
 * recorded failure evidence (task word, failure class, empty finish)
 * outranks the ambiguous `merged === false` close — closed-unmerged is
 * often superseded rather than failed — which outranks a standing
 * skip-gate decline; everything else is `pending`, coverage unknown.
 */
export type TestSupplyDeliveryBucket =
  | 'reverted'
  | 'broke_master'
  | 'held'
  | 'task_failed'
  | 'failure_class'
  | 'empty'
  | 'closed_unmerged'
  | 'skipped'
  | 'pending';

/** The adverse subset — delivery outcomes that mean the minted supply did not hold. */
export type TestSupplyAdverseBucket = 'reverted' | 'broke_master' | 'task_failed' | 'failure_class' | 'empty';

const ADVERSE_BUCKETS: ReadonlySet<TestSupplyDeliveryBucket> = new Set([
  'reverted', 'broke_master', 'task_failed', 'failure_class', 'empty',
]);

export function isTestSupplyJobId(jobId: string): boolean {
  return TEST_SUPPLY_JOB_ID.test(jobId);
}

export function testSupplyDeliveryBucket(o: RouterOutcome): TestSupplyDeliveryBucket | null {
  if (!isTestSupplyJobId(o.job_id)) return null;
  if (o.reverted === true) return 'reverted';
  // `!= null` covers the off-contract undefined a partial outcome
  // literal can carry: absent evidence is never a guessed breakage.
  if (o.red_master != null) return 'broke_master';
  if (o.merged === true) return 'held';
  if (o.task_outcome === 'failed') return 'task_failed';
  if (o.failure_class !== null) return 'failure_class';
  if (o.empty === true) return 'empty';
  if (o.merged === false) return 'closed_unmerged';
  if (o.skipped === true) return 'skipped';
  return 'pending';
}

/** One minted supply job's recorded delivery tallies inside the retained window. */
export interface TestSupplyDeliveryTally {
  /** RQ-TESTSUPPLY-* outcomes in the window — every bucket summed. */
  jobs: number;
  /** Outcomes carrying a recorded delivery verdict (every bucket but 'pending'). */
  evidenced: number;
  /** merged===true, not reverted, no red-master incident — coverage landed and held. */
  held: number;
  /** merged===true then reverted===true — delivered, then undone. */
  reverted: number;
  /** red_master non-null — the merge pipeline recorded the standing PR as a red-default-branch culprit. */
  brokeMaster: number;
  /** task_outcome==='failed' on an unmerged outcome — the member's recorded final word. */
  taskFailed: number;
  /** failure_class recorded on an unmerged outcome — a recorded failure that did not merge. */
  failureClass: number;
  /** empty===true on an unmerged outcome — the finish row recorded no diff. */
  empty: number;
  /** The empty bucket's recorded empty_class split — dispatchd's closed no_diff/error/unknown vocabulary. */
  emptyNoDiff: number;
  emptyError: number;
  emptyUnknown: number;
  /** merged===false with no stronger recorded signal — closed unmerged, often superseded rather than failed. */
  closedUnmerged: number;
  /** skipped===true — the skip gate declined the ready line; supply waste, never launched. */
  skipped: number;
  /** No delivery verdict recorded — in-flight or unresolved, coverage unknown. */
  pending: number;
  /** Distinct outcomes landing an adverse bucket — equals the adverse-bucket sum by construction. */
  adverse: number;
  /** The adverse bucket names present, sorted — the item id's evidence signature. */
  adverseBuckets: TestSupplyAdverseBucket[];
  /** Up to TEST_SUPPLY_OUTCOME_MAX_EXAMPLES recorded job_ids of adverse outcomes, first-seen order. */
  examples: string[];
}

/**
 * Pure fold: bucket each test-supply outcome and tally the delivery
 * picture. Non-test-supply outcomes return null from the bucket and
 * contribute nothing. `examples` collects only safe-shaped job_ids of
 * adverse outcomes, capped — a malformed id still counts in the
 * tallies, it is just never named.
 */
export function foldTestSupplyOutcomes(outcomes: readonly RouterOutcome[]): TestSupplyDeliveryTally {
  const tally: TestSupplyDeliveryTally = {
    jobs: 0, evidenced: 0, held: 0, reverted: 0, brokeMaster: 0,
    taskFailed: 0, failureClass: 0, empty: 0,
    emptyNoDiff: 0, emptyError: 0, emptyUnknown: 0,
    closedUnmerged: 0, skipped: 0, pending: 0,
    adverse: 0, adverseBuckets: [], examples: [],
  };
  const bucketCounts = new Map<TestSupplyDeliveryBucket, number>();
  for (const o of outcomes) {
    const bucket = testSupplyDeliveryBucket(o);
    if (bucket === null) continue;
    tally.jobs += 1;
    bucketCounts.set(bucket, (bucketCounts.get(bucket) ?? 0) + 1);
    if (bucket === 'pending') { tally.pending += 1; continue; }
    tally.evidenced += 1;
    if (bucket === 'held') tally.held += 1;
    else if (bucket === 'reverted') tally.reverted += 1;
    else if (bucket === 'broke_master') tally.brokeMaster += 1;
    else if (bucket === 'task_failed') tally.taskFailed += 1;
    else if (bucket === 'failure_class') tally.failureClass += 1;
    else if (bucket === 'empty') {
      tally.empty += 1;
      if (o.empty_class === 'no_diff') tally.emptyNoDiff += 1;
      else if (o.empty_class === 'error') tally.emptyError += 1;
      else tally.emptyUnknown += 1;
    }
    else if (bucket === 'closed_unmerged') tally.closedUnmerged += 1;
    else if (bucket === 'skipped') tally.skipped += 1;
    if (ADVERSE_BUCKETS.has(bucket)) {
      tally.adverse += 1;
      if (tally.examples.length < TEST_SUPPLY_OUTCOME_MAX_EXAMPLES && SAFE_JOB_ID.test(o.job_id)) {
        tally.examples.push(o.job_id);
      }
    }
  }
  tally.adverseBuckets = [...bucketCounts.keys()]
    .filter((b): b is TestSupplyAdverseBucket => ADVERSE_BUCKETS.has(b))
    .sort();
  return tally;
}

/** True when the recorded tallies cross the recurring-AND-predominant bar. */
export function testSupplyOutcomeBarCrossed(t: TestSupplyDeliveryTally): boolean {
  return t.evidenced >= TEST_SUPPLY_OUTCOME_MIN_EVIDENCED
    && t.adverse >= TEST_SUPPLY_OUTCOME_MIN_ADVERSE
    && t.adverse * 2 >= t.evidenced;
}

// ---------------------------------------------------------------------------
// Item
// ---------------------------------------------------------------------------

const NO_CHANGE = 'If the window has rolled forward, the pipeline\'s recorded deliveries recovered on their own (a since-fixed prompt or lane problem, a since-repaired queue line shape, cases that already existed deduping cleanly), the adverse rows trace to a one-off incident the fleet already absorbed, the cause is owner-side state this repo does not own, or the evidence is noise the bars should have refused — report no-change and name the evidence.';

/** The evidence pointers every prompt shares; the ledger path and command are named so the session can reproduce the fold. */
const EVIDENCE = 'The evidence is the append-only jobs ledger metrics/jobs.jsonl under the fleet runs directory (~/.ashlr-runs or $ASHLR_RUNS_DIR) folded by src/core/router/outcomes.ts into one router.outcome.v1 record per job over the retained tail window, filtered to job_id values matching the minted RQ-TESTSUPPLY-<digest> shape planTestSupply emits (src/core/driver/test-supply.ts). `merged`/`reverted` are the standing merge and revert verdicts joined from the merge-events, reward-signal, authority and revert-outcomes ledgers; `red_master` is the merge pipeline\'s recorded red-default-branch culprit verdict on the job\'s standing PR; `task_outcome` is the member\'s recorded end-of-session word; `failure_class` the recorded failure classification; `empty`/`empty_class` the finish row\'s measured no-diff verdict and its no_diff/error/unknown classification; `skipped` the skip gate\'s recorded launch decline.';

const REPRO = 'Reproduce the fold read-only with `phm router outcomes --json` (or --runs-dir <dir>): it returns one router.outcome.v1 record per job; keep the records whose job_id starts with RQ-TESTSUPPLY- and tally the delivery buckets — reverted (merged then reverted), broke_master (red_master recorded), held (merged, not reverted, no incident), task_failed, failure_class, empty, closed_unmerged (merged false with no stronger signal), skipped and pending (no verdict recorded) — every count over its own recorded denominator, unknown staying unknown.';

/**
 * The side-ledger joins the delivery tallies depend on, named with
 * their recorded states so the prompt can say which evidence classes
 * joined. merge_events/reward carry the PR-level merge verdicts beside
 * the jobs ledger's own phase rows; the authority and revert-outcomes
 * ledgers carry the non-jobs-ledger revert evidence; red-master.jsonl
 * is the only source of the broke_master bucket. 'skipped' authority
 * (no ledger configured) and 'missing' files are reported by name like
 * every other non-'read' state — absent coverage, never a recorded
 * zero.
 */
function sideLedgerStates(read: RouterOutcomeRead): string {
  return [
    `merge-events=${read.merge_events_state}`,
    `reward=${read.reward_state}`,
    `revert-ledger=${read.revert_ledger_state}`,
    `authority=${read.authority_state}`,
    `red-master=${read.red_master_state}`,
  ].join(', ');
}

/** True when any merge/revert/breakage side ledger the tallies depend on read degraded. */
function coverageDegraded(read: RouterOutcomeRead): boolean {
  return read.merge_events_state !== 'read'
    || read.reward_state !== 'read'
    || read.revert_ledger_state !== 'read'
    || (read.authority_state !== 'read' && read.authority_state !== 'skipped')
    || read.red_master_state !== 'read';
}

/** The recorded side-ledger states line, appended only when some join did not read cleanly. */
function coverageText(read: RouterOutcomeRead): string {
  if (!coverageDegraded(read)) return '';
  return ` Side-ledger coverage: ${sideLedgerStates(read)} — any state but 'read' means that evidence class did not join the outcome fold, so the tallies it feeds are recorded floors, never recorded zeros.`;
}

/** The cell's recorded tallies in one compact line every prompt quotes — denominators named, unknowns never zero-filled. */
function talliesText(t: TestSupplyDeliveryTally): string {
  const parts = [
    `jobs=${t.jobs}`,
    `evidenced=${t.evidenced}`,
    `held=${t.held}`,
    `reverted=${t.reverted}`,
    `broke_master=${t.brokeMaster}`,
    `task_failed=${t.taskFailed}`,
    `failure_class=${t.failureClass}`,
    `empty=${t.empty} (no_diff=${t.emptyNoDiff}, error=${t.emptyError}, unknown=${t.emptyUnknown})`,
    `closed_unmerged=${t.closedUnmerged}`,
    `skipped=${t.skipped}`,
    `pending=${t.pending}`,
    `adverse=${t.adverse}`,
  ];
  return parts.join(' ');
}

/** What each adverse bucket means for the supply pipeline, named so the session reads the right evidence first. */
function bucketNotes(t: TestSupplyDeliveryTally): string {
  const notes: string[] = [];
  if (t.reverted > 0) notes.push(`reverted=${t.reverted} — tests merged and were later undone: the added cases were wrong, the change conflicted, or the revert pass judged the diff harmful`);
  if (t.brokeMaster > 0) notes.push(`broke_master=${t.brokeMaster} — merges the pipeline recorded as red-default-branch culprits: the strongest possible non-delivery, the added tests or their change broke main`);
  if (t.taskFailed > 0) notes.push(`task_failed=${t.taskFailed} — batch members whose recorded end word was failed`);
  if (t.failureClass > 0) notes.push(`failure_class=${t.failureClass} — recorded failures that never merged (spawn errors, nonzero exits, give-ups)`);
  if (t.empty > 0) notes.push(`empty=${t.empty} — finish rows that produced no diff: for a test-supply job that is non-delivery unless the named cases already existed (a dedup race), which the ledger rows themselves can confirm`);
  return notes.join('; ');
}

function outcomePrompt(t: TestSupplyDeliveryTally, read: RouterOutcomeRead, partial: boolean): string {
  const lead = `Phantom's regression-test supply pipeline is minting work that keeps failing to deliver. src/core/driver/test-supply.ts planTestSupply mints RQ-TESTSUPPLY-<digest> P1 queue lines — batches of 4-8 missing test cases for one .test.* file — and the retained jobs-ledger window records ${t.jobs} outcome(s) for minted supply jobs: ${t.evidenced} carry a delivery verdict and ${t.adverse} of those are adverse (${t.adverseBuckets.join(', ')}). Every supply-side feed reads healthy in exactly this state — queue ids exist, the probe plans, agents keep appending candidates — while the queued batches keep not shipping tests.`;
  const scope = `The adverse outcomes are evidence, not the defect — what is in scope is why minted supply keeps failing to deliver: the queue lines' prompts may be too vague for the agent to act on ("Add tests to <file> for: <titles>" names cases but not the evidence for them — check whether the agent can reach the review threads, flake reports or failure logs the candidates were derived from), the minted file may already carry the cases by the time the job runs (a dedup race between planning and execution — empty finishes are the tell), the pool/lane the lines pin (codex-personal, tier=work) may be the wrong seat for test-authoring work, or the failure classes may share one recorded cause worth fixing upstream. Check the adverse jobs' ledger rows for their lane, failure_class and finish evidence before changing anything; test-supply-candidates.jsonl rows name {repo,file,title} only — the derivation evidence lives wherever the appending agent read it, so a candidate class that cannot point at reachable evidence will keep minting undeliverable work. Run the affected suite. ` + NO_CHANGE;
  const examples = t.examples.length > 0
    ? ` Recorded adverse job ids: ${t.examples.join(', ')} — each is a job_id in the same jobs ledger; grep metrics/jobs.jsonl for one to reach that job's claim, launch, finish and publish rows.`
    : '';
  const lines = [lead, '',
    `Recorded tallies for minted supply jobs: ${talliesText(t)}.${examples}`,
    '', bucketNotes(t) + '.',
    partial ? ' (The outcome tail was truncated or a side ledger was degraded, so every count above is a recorded floor, not a total.)' : '',
    coverageText(read),
    '', EVIDENCE, '', REPRO, '', scope];
  return lines.join('\n');
}

function outcomeItem(t: TestSupplyDeliveryTally, read: RouterOutcomeRead): CloudBacklogItem {
  return {
    id: `test-supply-outcome-${sha(t.adverseBuckets.join('|'))}`,
    title: `Test-supply pipeline: ${t.adverse} of ${t.evidenced} deliveries adverse`.slice(0, MAX_TITLE_CHARS),
    prompt: outcomePrompt(t, read, read.truncated || coverageDegraded(read)),
    area: 'test-supply',
    priority: 3,
  };
}

// ---------------------------------------------------------------------------
// Feed entry point
// ---------------------------------------------------------------------------

export interface TestSupplyOutcomeBacklogOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Runs dir holding metrics/jobs.jsonl and the side ledgers; $ASHLR_RUNS_DIR wins when absolute, else ~/.ashlr-runs. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** ASHLR home root override for the ashlarDir-rooted ledger joins (tests). */
  ashlarDir?: string;
  /** Authority-ledger evidence override forwarded to readRouterOutcomes (tests). */
  authorityEvidence?: readonly RouterOutcomeEvidenceRow[] | null;
}

/**
 * Backlog item for recurring adverse delivery of minted regression-test
 * supply. Total: any read or fold failure yields no items rather than
 * throwing into discovery.
 */
export async function testSupplyOutcomeBacklogItems(
  opts: TestSupplyOutcomeBacklogOptions,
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

    const read = await readRouterOutcomes({
      runsDir,
      ...(opts.ashlarDir !== undefined ? { ashlarDir: opts.ashlarDir } : {}),
      ...(opts.authorityEvidence !== undefined ? { authorityEvidence: opts.authorityEvidence } : {}),
    });
    // 'read' is the only trustworthy state: every other ledger state is
    // an unknown outcome set, and unknown never becomes a tally.
    if (read.state !== 'read') return [];

    const tally = foldTestSupplyOutcomes(read.outcomes);
    if (!testSupplyOutcomeBarCrossed(tally)) return [];

    const item = outcomeItem(tally, read);
    return CLOUD_REPO_PATTERN.test(repo) ? [{ ...item, repo }] : [item];
  } catch {
    return [];
  }
}

/** The repository name the fleet machinery records: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}
