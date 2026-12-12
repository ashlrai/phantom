/**
 * improve.experiment-stamp — the queue/dispatch writer src/core/improve/
 * activation.ts names as the remaining consumer. For every experiment the
 * verified journal holds in live exposure (canary/expanded — the only
 * states that may carry candidatePermille > 0) this pass resolves each
 * queued task's arm through experimentArmForTask and stamps the returned
 * `ab=<experimentId> arm=<candidate|control>` labels into the job's
 * router-queue.md attribute envelope. dispatchd's metric() re-reads that
 * line on every jobs.jsonl row it writes for the job, so the labels land
 * on the claim/launch/finish rows the per-arm outcome fold
 * (src/core/router/experiment-arms.ts) tallies into the completedPerArm
 * evidence expand requires. Until this writer existed, authorized
 * exposure was recorded but never allocated — see
 * experiment-backlog.ts's live-exposure cell.
 *
 * Eligibility — a line is stamped only when all of these hold:
 *  - it parses as ROUTER_LINE (the same shape restock.py and
 *    supersede.ts read) with status READY or CLAIMED. RUNNING lines are
 *    already executing and every other status (DROPPED, DONE-NOOP,
 *    HOLD-*, SUPERSEDED-BY-*, PR-OPEN, BLOCKED, …) is not dispatchable
 *    queue work.
 *  - its attribute envelope carries no `ab=`/`arm=` token under the same
 *    loose word-boundary read dispatchd applies — an existing label is
 *    operator or earlier-pass evidence and is never rewritten, so a
 *    closed experiment's cohort stays attributed to it.
 *  - the jobs ledger tail shows no execution-or-terminal row for the job
 *    id (claim, launch, batch_claim, launch_failed, launch_terminal,
 *    finish, task_outcome, outcome, publish, claude_recovery). Enqueue,
 *    pool, backoff, skip-gate and market rows are pre-dispatch evidence
 *    and do not block stamping. A job already dispatched keeps whatever
 *    labels its line carried at metric time; stamping it now would be
 *    post-hoc attribution, so it is skipped.
 *
 * Concurrent live exposure: the label vocabulary is single-valued — one
 * `ab=`/`arm=` pair per line — so each queued job joins exactly one
 * experiment's cohort. Jobs partition deterministically across the live
 * set by a sha256 slot on the job id (improve.experiment-stamp.v1), so a
 * long-lived expanded experiment cannot starve a newer canary of
 * assignments and every live experiment keeps gathering completedPerArm
 * evidence. Once stamped a line is never re-partitioned: cohort
 * membership is sticky, and a task's arm under its experiment never
 * flips (activation.ts's prefix-stability rule).
 *
 * Per-job kinds only: allocation is limited to experiments whose kind has
 * a per-job dispatch surface (experiments.ts EXPERIMENT_PER_JOB_KINDS —
 * routing and prompt). A 'skill' or 'loop' experiment's policy is not a
 * property of one dispatched job, so stamping its labels would mark both
 * arms with identical behavior and fold pure task-mix noise into the
 * per-arm outcome tallies expand reads. Those experiments stay journaled
 * in live exposure but are reported as noJobSurface and never consume a
 * cohort slot or a queue line.
 *
 * Honesty rules, same as activation.ts and the journal writers:
 *  - The journal is read through readExperimentJournal's verified chain;
 *    'missing' means no live exposure and a corrupt/unreadable/oversized
 *    journal stamps nothing — unverifiable exposure never allocates.
 *  - The jobs tail is bounded (ROUTER_OUTCOME_LEDGER_LIMIT); `jobs
 *    .truncated` reports the cut. A job whose execution rows aged out of
 *    the window is indistinguishable from undispatched work — the stamp
 *    is still deterministic per (experiment, task), so a late label
 *    lands on the same arm the task always drew.
 *  - Writes go through replaceQueueText: the dispatcher's ready.lock
 *    plus a whole-file before-snapshot check and atomic rename. Writers
 *    that hold the lock serialize; restock.py's unlocked rewrite is
 *    caught by the snapshot check and retried. A stamp lost to that race
 *    is re-derived by the next pass — stamps are idempotent.
 *  - Unknown stays unknown: an unreadable queue or jobs ledger reports
 *    its state and stamps nothing rather than guessing.
 *
 * The same pass then runs the prompt-kind dispatch consumer
 * (experiment-policy-apply.ts): every READY/CLAIMED line carrying
 * ab=/arm= labels — stamped this pass or already on the queue — has its
 * arm's policyDigest resolved through the improve.policy-document.v1
 * store, and a document declaring {"apply":"prompt-fragment"} gets its
 * fragment appended to queue/prompts/<job>.md under a content marker.
 * That is what makes a kind:'prompt' experiment's arms actually differ
 * at dispatch; the labels alone only measure identical prompts. Prompt
 * writes share the pass's apply flag: dry-run resolves and counts, and
 * an exhausted queue apply leaves prompts untouched (unverifiable
 * labels never reach a prompt file).
 */
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';

import { defaultRunsDir } from '../fleet/landed-closes-read.js';
import {
  ledgerEventName,
  ledgerJobId,
} from '../fleet/empty-cause.js';
import { readLedgerFile, readLedgerTail, parseJsonObjectLine, ROUTER_OUTCOME_LEDGER_RELATIVE } from '../router/outcomes.js';
import { replaceQueueText } from '../queue/dedupe.js';
import { ROUTER_LINE } from '../queue/supersede.js';
import { experimentArmForTask } from './activation.js';
import { foldLiveExposureExperiments } from './experiment-backlog.js';
import {
  applyExperimentPromptPolicies,
  experimentPromptPolicyIdle,
  type ExperimentPromptPolicyReport,
} from './experiment-policy-apply.js';
import {
  experimentJournalPath,
  experimentKindIsPerJob,
  experimentStates,
  readExperimentJournal,
  type ExperimentJournalRead,
  type ExperimentRecord,
} from './experiments.js';

export const EXPERIMENT_STAMP_SCHEMA = 'improve.experiment-stamp.v1';
export const EXPERIMENT_STAMP_PLAN_SCHEMA = 'improve.experiment-stamp-plan.v1';
/** router-queue.md read bound — the same healthy-queue bound order.ts applies. */
export const EXPERIMENT_STAMP_QUEUE_BYTES = 32 * 1024 * 1024;
/** One apply pass stamps at most this many lines; the next pass continues. */
export const EXPERIMENT_STAMP_EDIT_MAX = 1000;
/** Whole-file rewrite attempts per sync call when the queue moves under the lock. */
export const EXPERIMENT_STAMP_MAX_ATTEMPTS = 4;

/**
 * jobs.jsonl events that mean the job has been dispatched or resolved —
 * dispatchd's claim is the commit point, and launch/finish/outcome rows
 * are execution and verdict evidence. ledgerEventName folds
 * 'published' to 'publish'. Everything else (enqueue, queued, pool,
 * backoff holds/skips, dupcheck/empty-gate declines, precheck parks,
 * market rows on the work-market ledger) is pre-dispatch and stampable.
 */
const EXECUTED_EVENTS: ReadonlySet<string> = new Set([
  'claim',
  'launch',
  'batch_claim',
  'launch_failed',
  'launch_terminal',
  'finish',
  'task_outcome',
  'outcome',
  'publish',
  'claude_recovery',
]);

/** dispatchd's own loose label read, applied to attrs + ')' exactly as metric() does. */
const AB_ATTR = /\bab=(\S+?)[,),\s]/;
const ARM_ATTR = /\barm=(\S+?)[,),\s]/;

function attrsCarryLabels(attrs: string): boolean {
  const hay = `${attrs})`;
  return AB_ATTR.test(hay) || ARM_ATTR.test(hay);
}

/** Deterministic cohort slot for one job across `slots` live experiments. */
function stampSlot(jobId: string, slots: number): number {
  const digest = createHash('sha256').update(`improve.experiment-stamp.v1\n${jobId}`, 'utf8').digest();
  return digest.readUInt32BE(0) % slots;
}

export interface ExperimentStampEdit {
  /** 0-based line index in router-queue.md. */
  line: number;
  jobId: string;
  status: 'READY' | 'CLAIMED';
  experimentId: string;
  kind: ExperimentRecord['kind'];
  state: ExperimentRecord['state'];
  arm: 'candidate' | 'control';
  bucket: number;
  candidatePermille: number;
  /** The complete original line. */
  before: string;
  /** The complete stamped line. */
  after: string;
}

export interface ExperimentStampCounts {
  /** Queue lines scanned. */
  lines: number;
  /** ROUTER_LINE rows in READY/CLAIMED status considered for stamping. */
  candidates: number;
  /** Lines this pass stamps (bounded by EXPERIMENT_STAMP_EDIT_MAX). */
  stamped: number;
  /** Candidates already carrying ab=/arm= labels — never rewritten. */
  alreadyLabeled: number;
  /** Candidates with execution/terminal rows in the jobs tail — dispatch already committed. */
  executed: number;
  /** RUNNING lines seen (never stamped). */
  running: number;
  /** Candidates whose arm draw returned 'none' — unreachable for live exposure, fail-closed. */
  noArm: number;
}

export interface ExperimentStampPlan {
  schema: typeof EXPERIMENT_STAMP_PLAN_SCHEMA;
  /**
   * Live-exposure experiments in cohort-slot order (foldLiveExposureExperiments
   * seniority). jobSurface marks the ones whose kind has a per-job dispatch
   * surface and can therefore receive stamped labels; the rest are reported
   * but never allocated.
   */
  experiments: Array<{
    id: string;
    kind: ExperimentRecord['kind'];
    state: ExperimentRecord['state'];
    candidatePermille: number;
    jobSurface: boolean;
  }>;
  /** Live experiments whose kind has no per-job dispatch surface — never stamped. */
  noJobSurfaceExperiments: number;
  counts: ExperimentStampCounts;
  edits: ExperimentStampEdit[];
  /** True when eligible lines remained past EXPERIMENT_STAMP_EDIT_MAX. */
  editsTruncated: boolean;
}

/**
 * Pure stamp plan over one queue text. `experiments` must be the live
 * records in slot order (see liveExperimentRecords); `executedJobIds`
 * is the set of job ids the jobs tail proves dispatched or resolved.
 * Only records whose kind has a per-job dispatch surface
 * (experimentKindIsPerJob) join the cohort partition — the rest are
 * reported with jobSurface:false and consume no slot. Deterministic:
 * same inputs, same edits.
 */
export function planExperimentStamps(opts: {
  experiments: readonly ExperimentRecord[];
  queueText: string;
  executedJobIds?: ReadonlySet<string>;
}): ExperimentStampPlan {
  const experiments = [...opts.experiments];
  const allocatable = experiments.filter((r) => experimentKindIsPerJob(r.kind));
  const executed = opts.executedJobIds ?? new Set<string>();
  const counts: ExperimentStampCounts = {
    lines: 0, candidates: 0, stamped: 0, alreadyLabeled: 0, executed: 0, running: 0, noArm: 0,
  };
  const edits: ExperimentStampEdit[] = [];
  let editsTruncated = false;
  const lines = opts.queueText.split('\n');
  counts.lines = lines.length;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const match = ROUTER_LINE.exec(line);
    if (!match) continue;
    const status = match[2]!.toUpperCase();
    if (status === 'RUNNING') { counts.running += 1; continue; }
    if (status !== 'READY' && status !== 'CLAIMED') continue;
    counts.candidates += 1;
    const attrs = match[5]!;
    if (attrsCarryLabels(attrs)) { counts.alreadyLabeled += 1; continue; }
    const jobId = match[4]!;
    if (executed.has(jobId)) { counts.executed += 1; continue; }
    if (allocatable.length === 0) continue;
    const record = allocatable[stampSlot(jobId, allocatable.length)]!;
    const decision = experimentArmForTask(record, jobId);
    if (!decision.ok || decision.arm === 'none' || decision.labels === null) { counts.noArm += 1; continue; }
    const insertion = attrs.trim() === ''
      ? `ab=${decision.labels.ab} arm=${decision.labels.arm}`
      : `, ab=${decision.labels.ab} arm=${decision.labels.arm}`;
    // match[0] ends at the attrs-closing ')': insert before it, keep the rest of the line.
    const after = `${line.slice(0, match[0].length - 1)}${insertion})${line.slice(match[0].length)}`;
    if (edits.length < EXPERIMENT_STAMP_EDIT_MAX) {
      edits.push({
        line: i, jobId, status: status as 'READY' | 'CLAIMED',
        experimentId: record.id, kind: record.kind, state: record.state,
        arm: decision.arm as 'candidate' | 'control', bucket: decision.bucket,
        candidatePermille: decision.candidatePermille, before: line, after,
      });
      counts.stamped += 1;
    } else {
      editsTruncated = true;
    }
  }
  return {
    schema: EXPERIMENT_STAMP_PLAN_SCHEMA,
    experiments: experiments.map((r) => ({
      id: r.id, kind: r.kind, state: r.state, candidatePermille: r.allocation.candidatePermille,
      jobSurface: experimentKindIsPerJob(r.kind),
    })),
    noJobSurfaceExperiments: experiments.length - allocatable.length,
    counts,
    edits,
    editsTruncated,
  };
}

/** Live-exposure records in cohort-slot order: the backlog feed's own seniority sort. */
export function liveExperimentRecords(read: ExperimentJournalRead): ExperimentRecord[] {
  if (read.state !== 'read') return [];
  const states = experimentStates(read);
  return foldLiveExposureExperiments(read.rows)
    .map((e) => states.get(e.id))
    .filter((r): r is ExperimentRecord => r !== undefined);
}

export interface ExperimentStampOptions {
  /** Fleet runs dir (defaultRunsDir()); queue/metrics paths derive from it. */
  runsDir?: string;
  /** Test/diagnostic overrides; production resolves them from runsDir. */
  queuePath?: string;
  journalPath?: string;
  jobsPath?: string;
  /** Write the stamped queue; default is a read-only plan. */
  apply?: boolean;
  maxAttempts?: number;
  signal?: AbortSignal;
}

export interface ExperimentStampResult {
  schema: typeof EXPERIMENT_STAMP_SCHEMA;
  applied: boolean;
  attempts: number;
  journalState: ExperimentJournalRead['state'];
  journalPath: string;
  /** 'not-read' when the pass stopped before touching the file (no live exposure, aborted). */
  queueState: 'read' | 'missing' | 'unreadable' | 'not-file' | 'too-large' | 'error' | 'not-read';
  queuePath: string;
  jobsState: 'read' | 'missing' | 'unreadable' | 'not-file' | 'too-large' | 'error' | 'not-read';
  jobsPath: string;
  /** Verified live-exposure experiments the pass could allocate across. */
  liveExperiments: number;
  /** The jobs tail hit its byte bound — executed-set coverage is a lower bound. */
  jobsTruncated: boolean;
  plan: ExperimentStampPlan | null;
  /**
   * The prompt-kind dispatch consumer (experiment-policy-apply.ts):
   * resolves each labeled READY/CLAIMED line's arm policyDigest through
   * the document store and appends declared prompt fragments to
   * queue/prompts/<job>.md. 'not-run' whenever the pass never reached a
   * plan (no live exposure, unreadable inputs, aborted, exhausted apply).
   */
  promptPolicy: ExperimentPromptPolicyReport;
  /** Set when the pass could not run to a plan (unreadable inputs, apply failure). */
  error?: string;
}

function stampBase(
  journal: ExperimentJournalRead,
  journalPath: string,
  queuePath: string,
  jobsPath: string,
  liveExperiments: number,
): Omit<ExperimentStampResult, 'applied' | 'attempts' | 'plan' | 'promptPolicy'> {
  return {
    schema: EXPERIMENT_STAMP_SCHEMA,
    journalState: journal.state,
    journalPath,
    queueState: 'not-read',
    queuePath,
    jobsState: 'not-read',
    jobsPath,
    liveExperiments,
    jobsTruncated: false,
  };
}

/**
 * One stamp pass: verify the journal, fold live exposure, then — per
 * attempt — read the queue and jobs tail, plan, and (with apply) rewrite
 * the queue under ready.lock. Never throws for input problems; they come
 * back as states. A moved queue retries up to maxAttempts.
 */
export async function syncExperimentStamps(opts: ExperimentStampOptions = {}): Promise<ExperimentStampResult> {
  const runsDir = opts.runsDir ?? defaultRunsDir();
  const journalPath = opts.journalPath ?? experimentJournalPath();
  const queuePath = opts.queuePath ?? join(runsDir, 'queue', 'router-queue.md');
  const jobsPath = opts.jobsPath ?? join(runsDir, ROUTER_OUTCOME_LEDGER_RELATIVE);
  const journal = readExperimentJournal(journalPath);
  const live = liveExperimentRecords(journal);
  const base = stampBase(journal, journalPath, queuePath, jobsPath, live.length);
  const promptsDir = join(runsDir, 'queue', 'prompts');
  if (live.length === 0) {
    return {
      ...base,
      applied: false,
      attempts: 0,
      plan: null,
      promptPolicy: experimentPromptPolicyIdle(promptsDir),
    };
  }

  const maxAttempts = Math.max(1, Math.floor(opts.maxAttempts ?? EXPERIMENT_STAMP_MAX_ATTEMPTS));
  let lastPlan: ExperimentStampPlan | null = null;
  let queueState: ExperimentStampResult['queueState'] = 'error';
  let jobsState: ExperimentStampResult['jobsState'] = 'error';
  let jobsTruncated = false;
  let attempts = 0;
  let applied = false;
  let failure: string | undefined;
  // The queue text the prompt-policy phase resolves labels from: the
  // post-write text on a landed apply, the in-memory stamped text on a
  // dry run, the last-read text when nothing needed stamping, and null
  // when every apply attempt lost the queue race (unverifiable labels
  // never reach a prompt file).
  let effectiveQueueText: string | null = null;

  for (let attempt = 0; attempt < maxAttempts && !opts.signal?.aborted; attempt++) {
    attempts = attempt + 1;
    const queue = await readLedgerFile(queuePath, EXPERIMENT_STAMP_QUEUE_BYTES);
    queueState = queue.state;
    if (queue.state !== 'read') break;
    const jobs = await readLedgerTail(jobsPath);
    jobsState = jobs.state;
    jobsTruncated = jobs.state === 'read' ? jobs.truncated : false;
    if (jobs.state !== 'read' && jobs.state !== 'missing') break;

    // Executed-set: only candidate job ids matter, but the queue scan runs
    // inside the plan — collect ids first so the ledger fold stays bounded
    // to work that can actually be stamped.
    const candidateIds = new Set<string>();
    for (const line of queue.text.split('\n')) {
      const match = ROUTER_LINE.exec(line);
      if (!match) continue;
      const status = match[2]!.toUpperCase();
      if ((status === 'READY' || status === 'CLAIMED') && !attrsCarryLabels(match[5]!)) {
        candidateIds.add(match[4]!);
      }
    }
    const executedJobIds = new Set<string>();
    if (jobs.state === 'read' && candidateIds.size > 0) {
      for (const line of jobs.text.split('\n')) {
        if (line.trim() === '') continue;
        const row = parseJsonObjectLine(line);
        if (!row) continue;
        const event = ledgerEventName(row);
        if (event === null || !EXECUTED_EVENTS.has(event)) continue;
        const jobId = ledgerJobId(row);
        if (jobId !== null && candidateIds.has(jobId)) executedJobIds.add(jobId);
      }
    }

    const plan = planExperimentStamps({ experiments: live, queueText: queue.text, executedJobIds });
    lastPlan = plan;

    // Apply the plan's edits onto the same snapshot — the text the
    // prompt-policy phase resolves labels from whether or not the queue
    // write itself lands.
    const lines = queue.text.split('\n');
    for (const edit of plan.edits) lines[edit.line] = edit.after;
    const stampedText = lines.join('\n');
    if (!opts.apply) {
      effectiveQueueText = stampedText;
      break;
    }
    if (plan.counts.stamped === 0 || stampedText === queue.text) {
      effectiveQueueText = queue.text;
      break;
    }
    // Swap under the dispatcher's lock. replaceQueueText throws when the
    // file moved — the next attempt re-reads and re-plans against fresh
    // evidence.
    try {
      replaceQueueText(queuePath, queue.text, stampedText);
      applied = true;
      effectiveQueueText = stampedText;
      break;
    } catch {
      if (attempt + 1 >= maxAttempts) failure = 'queue-changed';
      continue;
    }
  }

  const promptPolicy = effectiveQueueText === null || opts.signal?.aborted
    ? experimentPromptPolicyIdle(
        promptsDir,
        live.filter((e) => e.kind === 'prompt').length,
        opts.signal?.aborted ? 'aborted' : undefined,
      )
    : await applyExperimentPromptPolicies({
        experiments: live,
        queueText: effectiveQueueText,
        storeDir: dirname(journalPath),
        promptsDir,
        apply: opts.apply === true,
        signal: opts.signal,
      });

  return {
    ...base,
    applied,
    attempts,
    queueState,
    jobsState,
    jobsTruncated,
    plan: lastPlan,
    promptPolicy,
    ...(failure !== undefined ? { error: failure } : {}),
  };
}
