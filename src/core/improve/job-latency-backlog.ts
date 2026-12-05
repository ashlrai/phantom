/**
 * jobs.jsonl per-phase latency → self-improvement backlog items.
 *
 * `phm fleet job-latency` (src/core/fleet/job-latency.ts) folds the fleet's
 * append-only jobs ledger into per-phase wall-time totals: queue_wait
 * (queued→launch), checkout (launch→checkout_complete), model
 * (checkout_complete→finish), worker (launch→finish), publish_wait
 * (finish→publish), ci (ci_start→ci_complete) and merge
 * (ci_complete→merged). Each phase row carries measured_jobs,
 * missing_jobs, total_seconds and the report's own fix_line, and
 * top_wastes ranks the phases by recorded total wait — where the fleet's
 * job wall-clock actually goes.
 *
 * Its sibling section, git_contention, already folds into the backlog
 * (git-contention-backlog.ts). The phases section had no fold: the
 * per-phase totals and their fix lines only ever reached the report
 * itself — a report someone had to run and read. A fleet whose jobs
 * kept piling their wall time into one phase (model execution, CI,
 * merge-queue dwell, queue admission) looked like ordinary numbers in a
 * file nobody opened, and the phase's own fix line sat as a suggestion,
 * never queued work.
 *
 * jobLatencyBacklogItems carries the same fold into discoverBacklog, so
 * `phm improve discover` and the scheduler's autoDiscover queue it
 * exactly like the sibling jobs-ledger feeds beside it.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. metrics/jobs.jsonl is read once through readLedgerTail's
 *    bounded no-follow tail at ROUTER_OUTCOME_LEDGER_LIMIT; nothing is
 *    written and no network is touched. The bounded tail is the evidence
 *    window: phases pair lifecycle boundaries per job id exactly as the
 *    report folds them, so a truncated tail folds lower-bound flagged.
 *  - The report's own verdict, not an invented bar. A phase emits only
 *    when jobLatency measured it on at least JOB_LATENCY_PHASE_MIN_MEASURED
 *    job attempts AND its recorded total_seconds reaches
 *    JOB_LATENCY_PHASE_MIN_TOTAL_SECONDS — enough samples that the total
 *    is not one fluke, and enough accumulated wait that the phase is a
 *    fleet-level bottleneck rather than noise. total_seconds is quoted
 *    only as recorded; missing_jobs is quoted as the report counts it
 *    (attempts that lacked both boundaries), never guessed.
 *  - Adverse means recorded, never inferred. There is no per-phase
 *    "bad" verdict in the ledger — the phases measure where time goes,
 *    not whether it was wrong. The emit bars are deliberately conservative
 *    precisely because the signal is descriptive: only a phase that is
 *    both well-measured and materially slow becomes work.
 *  - One source, one ledger. A missing or unreadable jobs.jsonl silences
 *    the whole source; an empty or boundary-sparse ledger yields phases
 *    with total_seconds null and emits nothing.
 *  - Fleet machinery only. The phases describe this install's dispatch,
 *    checkout, model, publish, CI and merge path — they carry no
 *    repository column — so items emit only when the backlog target's
 *    repository name is 'phantom', the same last-segment rule the sibling
 *    fleet-evidence feeds apply.
 *  - Dedup is downstream. The item id hashes the phase identity — never
 *    the totals, counts or timestamps — so a refresh re-derives the same
 *    ids and appendUserBacklogItems adds only what is new; a phase whose
 *    wait shrinks below the bars simply stops re-adding.
 *  - Every emitted prompt keeps the evidence framing: totals and counts
 *    are quoted only as recorded, the report's fix_line is quoted
 *    verbatim, and the brief carries the usual no-change escape.
 *
 * The same ledger can also prove a missing producer. The checkout and
 * model phases pair on the checkout_complete boundary, and the
 * git_contention checkout p90 and manual-recovery rate read the same
 * rows — yet nothing in this tree appends that event, so on a fleet
 * that dispatches steadily those phases stay unmeasured forever and no
 * phase item ever names why. When the retained tail measures enough
 * worker attempts (launch→finish pairs) but not one usable
 * checkout_complete row, checkoutBoundaryItem emits one priority-3
 * item directing the pinned dispatcher's post-checkout emission
 * (contrib/mac/dispatchd.py — a normal reviewed source change whose
 * install still needs Security review and re-pin). The diagnostic
 * reserves one slot of the item cap ahead of the lowest-ranked phase:
 * it explains why the phases it hides can never report.
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { ledgerEventName } from '../fleet/empty-cause.js';
import { jobLatency } from '../fleet/job-latency.js';
import { isNodePoolLedgerRow, ledgerJobId } from '../fleet/jobs-ledger-dialect.js';
import { readLedgerTail, ROUTER_OUTCOME_LEDGER_LIMIT, ROUTER_OUTCOME_LEDGER_RELATIVE } from '../router/outcomes.js';
import { scrubSecrets } from '../util/scrub.js';

/** Items one call may emit; the vocabulary is eight phases plus the missing-boundary diagnostic, so the cap bounds nothing real. */
export const JOB_LATENCY_MAX_ITEMS = 9;
const JOB_LATENCY_ITEM_HARD_MAX = 25;
/** Job attempts a phase must be measured on before its total counts as recurring evidence. */
export const JOB_LATENCY_PHASE_MIN_MEASURED = 10;
/**
 * Recorded wait (seconds) a phase must accumulate across the bounded tail
 * before it counts as a fleet-level bottleneck. Six hours over the tail's
 * recent weeks is ~tens of minutes a day — below that the phase is noise
 * next to the sibling evidence feeds, so it never queues a session.
 */
export const JOB_LATENCY_PHASE_MIN_TOTAL_SECONDS = 6 * 60 * 60;
/** The fleet's own repository label: phase evidence is this install's machinery, never another target's. */
const FLEET_REPO_NAME = 'phantom';
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;

export interface JobLatencyItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Runs dir holding metrics/jobs.jsonl; $ASHLR_RUNS_DIR wins when set. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Ledger override (default: <runsDir>/metrics/jobs.jsonl). */
  journalPath?: string;
  /** Most items one call emits (default JOB_LATENCY_MAX_ITEMS, hard-capped). */
  limit?: number;
}

/** One phase that cleared the measured-and-material bars. */
export interface JobLatencyPhaseCell {
  phase: string;
  /** Job attempts the phase was measured on (both boundaries recorded and unambiguous). */
  measuredJobs: number;
  /** Attempts the report counted but could not measure this phase on; null when the report had no ledger. */
  missingJobs: number | null;
  /** Recorded total wait in seconds across measured attempts. */
  totalSeconds: number;
  /** Mean recorded wait per measured attempt. */
  meanSeconds: number;
  /** The report's own suggested fix line, quoted verbatim into the prompt. */
  fixLine: string;
  /** True when the bounded tail cut older rows: totals are a lower bound. */
  lowerBound: boolean;
}

type PhaseRow = ReturnType<typeof jobLatency>['phases'][number];

/**
 * Pure: the phases of a jobLatency report that cleared the bars, sorted by
 * recorded total wait descending — the same ranking top_wastes applies.
 * A phase with total_seconds null (no measured attempt) or under either
 * bar is dropped, never guessed.
 */
export function selectJobLatencyPhases(phases: readonly PhaseRow[], lowerBound = false): JobLatencyPhaseCell[] {
  const out: JobLatencyPhaseCell[] = [];
  for (const row of phases) {
    if (row.total_seconds === null) continue;
    if (row.measured_jobs < JOB_LATENCY_PHASE_MIN_MEASURED) continue;
    if (row.total_seconds < JOB_LATENCY_PHASE_MIN_TOTAL_SECONDS) continue;
    out.push({
      phase: row.phase,
      measuredJobs: row.measured_jobs,
      missingJobs: row.missing_jobs,
      totalSeconds: row.total_seconds,
      meanSeconds: row.total_seconds / row.measured_jobs,
      fixLine: row.fix_line,
      lowerBound,
    });
  }
  return out.sort((a, b) => b.totalSeconds - a.totalSeconds || a.phase.localeCompare(b.phase));
}

/** The repository name both vocabularies record: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

/** Ledger-recorded text is unbounded; scrub secrets, flatten to one line and cap. */
function fieldText(value: string, max: number): string {
  return scrubSecrets(value).replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, max);
}

const NO_CHANGE = 'If the window has rolled forward, the phase is no longer the recorded bottleneck (the fleet rebalanced, the offending stage was fixed, or dispatch slowed everywhere so no single phase dominates), the boundary evidence went sparse, or the cause is owner-side or pinned ops machinery (credentials, billing, the Security-reviewed dispatcher/launcher files under contrib/mac and ~/.ashlr-runs/bin, the host itself) — report no-change and name the evidence.';

/** The evidence pointers every prompt shares; the write-only-report gap is named so the session can reproduce the fold. */
const EVIDENCE = 'The evidence is the lifecycle boundary rows of metrics/jobs.jsonl under the fleet runs directory (~/.ashlr-runs or $ASHLR_RUNS_DIR) — the enqueue/queued arrival, launch, checkout_complete, finish, publish/published, ci_start, ci_complete and merged/CLOSED/MERGED stamps dispatchd and the outcome reconciler append per job attempt. `phm fleet job-latency --json` folds the same rows into its phases and top_wastes sections — per-phase measured_jobs, missing_jobs, total_seconds and fix_line — the ranking this backlog counts but never prints. Until this feed the phases fed only that report: no fold turned a recurring material wait into work.';

/** Per-phase "what this repository owns" guidance — where each wait's cause lives in this tree. */
const PHASE_OWNS: Record<string, string> = {
  queue_wait: 'queue admission and dispatch: the work-market selection, lane capacity and dispatch scheduling that decide when a queued job launches (src/core/fleet dispatch and queue specs, the work-market claim path). A long queue_wait is jobs waiting for a capable, healthy executor with quota and capacity — find whether dispatch is leaving ready work unfed, whether lane hints are blocking capable seats, or whether admission itself is serialized.',
  checkout: 'worktree and checkout preparation: the launch→checkout_complete span where the worker materializes the repository (src/core/fleet/worktrees.ts, the safe-git checkout paths, worktree reuse). A long checkout is preparation dominating the slot — find whether worktrees are rebuilt instead of reused, whether the checkout fetches more than the job needs, or whether git contention (the sibling git-contention feed) is inflating it.',
  model: 'model execution: the checkout_complete→finish span where the agent session actually runs — prompt assembly, context size, tool-call round-trips and the model itself. A long model phase is the worker\'s core cost — find whether prompts carry repeated or oversized context, whether the lane\'s prompt template or model assignment is wrong for the job shape, or whether tool work is being duplicated.',
  worker: 'the whole worker slot: launch→finish, the sum of checkout, model and whatever the boundaries do not isolate. Its fix line already notes checkout and model refine it when their boundaries exist — treat this as the umbrella signal and the other phases as the decomposition. A long worker slot with no dominant component points at orchestration overhead between the recorded boundaries.',
  publish_wait: 'post-finish publish delay: the finish→publish span where a completed worker waits for its PR to be opened — the publish station, publisher capacity and PR-creation path. A long publish_wait is finished work sitting unpublished — find whether the publisher is saturated, serialized or missing, and whether publish claims are being recorded late.',
  check_wait: 'post-publish check admission: the publish→ci_start span where an open PR waits for its checks to be admitted — runner availability, workflow concurrency limits, merge-queue batching or a delayed check trigger. A long check_wait is published work sitting before CI even starts — find whether check admission is serialized behind a concurrency group, whether runners are saturated, or whether the trigger itself is delayed. The .github/workflows files and the runner pool are pinned ops machinery: if the cause lives there, report no-change and name the evidence.',
  ci: 'the CI critical path: ci_start→ci_complete, the checks a pull request must pass. A long ci phase is verification dominating wall time — find whether suites run serially where they could shard, whether the changed-file selection runs more than the diff needs, whether duplicate or retry work inflates the run, or whether a single slow suite gates everything. The .github/workflows files are pinned ops machinery: if the cause lives there, report no-change and name the evidence.',
  merge: 'post-CI merge dwell: ci_complete→merged, the wait from green checks to landing — the merge queue, auto-merge admission and required-check evaluation. A long merge phase is verified work waiting to land — find whether the merge queue is serialized behind unrelated PRs, whether auto-merge is armed late, or whether a required check re-runs after green.',
};

function phaseTitle(cell: JobLatencyPhaseCell): string {
  const names: Record<string, string> = {
    queue_wait: 'queue admission', checkout: 'checkout preparation', model: 'model execution',
    worker: 'worker slot', publish_wait: 'publish wait', check_wait: 'check admission wait', ci: 'CI', merge: 'merge queue dwell',
  };
  return `Fleet job ${names[cell.phase] ?? cell.phase} is a recorded latency bottleneck`;
}

function phasePrompt(cell: JobLatencyPhaseCell): string {
  const hours = cell.totalSeconds >= 3600 ? `${(cell.totalSeconds / 3600).toFixed(1)}h` : `${Math.round(cell.totalSeconds / 60)}m`;
  const mean = cell.meanSeconds >= 60 ? `${(cell.meanSeconds / 60).toFixed(1)}m` : `${Math.round(cell.meanSeconds)}s`;
  const missing = cell.missingJobs === null ? '' : `; ${cell.missingJobs} attempt(s) lacked both boundaries and went unmeasured`;
  const bound = cell.lowerBound ? ' The jobs.jsonl tail was truncated, so these totals are a lower bound.' : '';
  const owns = PHASE_OWNS[cell.phase] ?? 'the fleet machinery that owns this stage of the job lifecycle.';
  return [
    `Phantom's fleet jobs keep spending recorded wall time in the '${cell.phase}' phase — ${hours} across ${cell.measuredJobs} measured job attempt(s) (mean ${mean} per attempt${missing}), the self-improvement work this backlog exists for.`,
    '',
    `The report's own fix line for this phase: "${fieldText(cell.fixLine, 400)}".${bound}`,
    '',
    EVIDENCE,
    '',
    `What this repository owns: ${owns} Fix the cause in this repository — the phase is where the fleet's job wall-clock concentrates, so reducing it raises every lane's throughput. If the phase is no longer the recorded bottleneck or the window no longer reproduces it — ${NO_CHANGE}`,
  ].join('\n');
}

function phaseItem(cell: JobLatencyPhaseCell, repo: string): CloudBacklogItem {
  const id = `fleet-joblatency-${cell.phase}-${createHash('sha256').update(`job-phase:${cell.phase}`).digest('hex').slice(0, 16)}`;
  return {
    id,
    title: phaseTitle(cell).slice(0, MAX_TITLE_CHARS),
    prompt: phasePrompt(cell),
    area: 'job-latency',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/** The lifecycle boundary whose absence this feed diagnoses; the checkout/model phases, git_contention checkout metrics and order tracing all key on it. */
const CHECKOUT_BOUNDARY_EVENT = 'checkout_complete';

/**
 * True when the retained tail carries at least one checkout_complete row the
 * phase fold could pair. jobLatency's own row filters apply: node-pool
 * telemetry, launched:false admission retirements and RQ-BATCH-* session
 * wrappers never feed a phase, and a row with no job id cannot pair either,
 * so none of them prove a working producer. The event name resolves across
 * the event|type|kind dialect case-insensitively, exactly as the fold's
 * boundaryEvent does — anything it would not pair does not count.
 */
function checkoutBoundaryRecorded(text: string): boolean {
  for (const line of text.split(/\r?\n/)) {
    if (!/checkout_complete/i.test(line)) continue;
    let row: Record<string, unknown>;
    try {
      const value: unknown = JSON.parse(line);
      if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
      row = value as Record<string, unknown>;
    } catch {
      continue;
    }
    if (isNodePoolLedgerRow(row) || row.launched === false) continue;
    const id = ledgerJobId(row);
    if (id === null || id.startsWith('RQ-BATCH-')) continue;
    if (ledgerEventName(row) === CHECKOUT_BOUNDARY_EVENT) return true;
  }
  return false;
}

const BOUNDARY_NO_CHANGE = 'If the retained window has rolled forward, checkout_complete rows now appear in the tail, the fleet no longer runs enough measured worker attempts, the checkout boundary is deliberately emitted under a different event name the readers should fold instead, or the window no longer reproduces the gap — report no-change and name the evidence.';

function checkoutBoundaryPrompt(measuredJobs: number, ledgerJobs: number | null, lowerBound: boolean): string {
  const bound = lowerBound ? ' The jobs.jsonl tail was truncated, so this is the retained suffix only.' : '';
  const jobs = ledgerJobs === null ? '' : ` across ${ledgerJobs} job attempt(s) carrying lifecycle boundaries`;
  return [
    `Phantom's fleet jobs ledger records ${measuredJobs} measured worker attempt(s) (launch→finish pairs)${jobs} in the retained tail, but not one usable checkout_complete boundary row${bound} — the checkout and model phases, the git_contention checkout p90 and manual-recovery rate, and order tracing can never measure a boundary that is never written.`,
    '',
    'The boundary dialect is already contracted: `phm fleet job-latency` pairs launch→checkout_complete for the checkout phase and checkout_complete→finish for the model phase, and reads `manual_checkout_recovery: true|false` on the same rows for the git_contention recovery rate (CONTRACT.md, fleet.job-latency.v1). The readers are complete; the producer is missing — nothing in this tree appends checkout_complete to metrics/jobs.jsonl.',
    '',
    'What this repository owns: the fleet job lifecycle stamps are written by the pinned dispatcher — contrib/mac/dispatchd.py is the single source for the live ~/.ashlr-runs/bin/dispatchd.py, with its checkout helpers alongside it. Land the emission here as a normal reviewed source change: when a job attempt\'s worktree/checkout preparation completes, append the checkout_complete boundary row for that job id in the same jobs.jsonl dialect as the launch and finish rows, carrying manual_checkout_recovery true|false when the checkout took the manual recovery path. Installation still requires Security review and re-pin before contrib/mac/install.sh — that is the sanctioned path for this machinery, not a reason to report no-change.',
    '',
    EVIDENCE,
    '',
    BOUNDARY_NO_CHANGE,
  ].join('\n');
}

/**
 * The missing-producer diagnostic, or null when the evidence does not
 * support it: fewer than JOB_LATENCY_PHASE_MIN_MEASURED measured worker
 * attempts means the fleet is too quiet for absence to be systematic, and
 * any usable checkout_complete row means a producer exists (pairing
 * ambiguity is a different problem the phase bars already describe).
 */
function checkoutBoundaryItem(
  report: ReturnType<typeof jobLatency>,
  text: string,
  lowerBound: boolean,
  repo: string,
): CloudBacklogItem | null {
  const worker = report.phases.find((row) => row.phase === 'worker');
  if (worker === undefined || worker.measured_jobs < JOB_LATENCY_PHASE_MIN_MEASURED) return null;
  if (checkoutBoundaryRecorded(text)) return null;
  const id = `fleet-joblatency-checkout_boundary-${createHash('sha256').update(`job-boundary:${CHECKOUT_BOUNDARY_EVENT}`).digest('hex').slice(0, 16)}`;
  return {
    id,
    title: 'Fleet job ledger has no checkout_complete boundary producer',
    prompt: checkoutBoundaryPrompt(worker.measured_jobs, report.jobs, lowerBound),
    area: 'job-latency',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/** Backlog items for the jobs ledger's recurring material phase waits plus the missing checkout-boundary diagnostic. Total: any read or fold failure yields no items. */
export async function jobLatencyBacklogItems(opts: JobLatencyItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const home = opts.homeDir ?? homedir();
    // Same precedence the writers' own readers apply: explicit dir, then
    // a non-empty ASHLR_RUNS_DIR, then ~/.ashlr-runs.
    const envRuns = process.env['ASHLR_RUNS_DIR']?.trim();
    const runsDir = opts.runsDir ?? (envRuns !== undefined && envRuns !== '' ? envRuns : join(home, '.ashlr-runs'));
    const path = opts.journalPath ?? join(runsDir, ROUTER_OUTCOME_LEDGER_RELATIVE);
    const tail = await readLedgerTail(path, ROUTER_OUTCOME_LEDGER_LIMIT);
    // A missing ledger is a clean empty source; an unreadable or non-file
    // read means evidence exists that cannot be trusted — fail closed. A
    // truncated tail still folds, lower-bound flagged.
    if (tail.state !== 'read') return [];
    const report = jobLatency(tail.text);
    if (!report.known) return [];
    const cells = selectJobLatencyPhases(report.phases, tail.truncated === true);
    // The missing-boundary diagnostic reserves one cap slot ahead of the
    // lowest-ranked phase wait: it explains why the checkout and model
    // phases — and the git_contention checkout metrics — can never report.
    const boundary = checkoutBoundaryItem(report, tail.text, tail.truncated === true, repo);
    const limit = Math.max(1, Math.min(opts.limit ?? JOB_LATENCY_MAX_ITEMS, JOB_LATENCY_ITEM_HARD_MAX));
    const phaseBudget = Math.max(0, limit - (boundary === null ? 0 : 1));
    const items = cells.slice(0, phaseBudget).map((cell) => phaseItem(cell, repo));
    if (boundary !== null) items.push(boundary);
    return items;
  } catch {
    return [];
  }
}
