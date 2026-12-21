import { readdir, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { launchableExitCode, planLaunchable, type LaunchableLane, type LaunchablePlan } from '../core/fleet/launchable.js';
import { emptyGateSkips, precheckGateSkips, readReadyRetryBlocks } from '../core/fleet/empty-retry.js';
import { activeLaunchJobs } from '../core/fleet/active-attempts.js';
import { readReadyDuplicateRequests } from '../core/fleet/duplicate-request.js';
import { readReadyDeadJobs } from '../core/fleet/ready-dead.js';
import { readReadyRepoPauses } from '../core/fleet/ready-repo-pause.js';
import { readReadyRecoveryWaits } from '../core/fleet/ready-recovery-wait.js';
import { readReadyTerminalNoops } from '../core/fleet/ready-terminal.js';
import { readReadyLaunchHolds } from '../core/fleet/ready-launch-hold.js';
import { readReadyParks } from '../core/fleet/ready-precheck-park.js';
import { readReadyRecuts } from '../core/fleet/ready-recut.js';
import { readReadyTargetInflight } from '../core/fleet/ready-target-inflight.js';
import { readReadyInflight } from '../core/fleet/ready-inflight.js';
import { readTail } from '../core/fleet/ledger-lines.js';
import { jobsTailNote } from '../core/fleet/report-ledger.js';
import { readPromptTexts } from '../core/fleet/prompt-texts.js';
import { readReadyAdmission } from '../core/fleet/ready-admission.js';
import { readReadyWorktrees } from '../core/fleet/ready-worktree.js';
import { readRunsDiskGate } from '../core/fleet/disk-gate.js';
import { diskGuardedJobIds } from '../core/fleet/lane-starve.js';
import { queueStatusFailureMessage } from '../core/fleet/queue-status-read.js';

const SCHEMA = 'fleet.launchable.v1';
const MAX_BYTES = 8 * 1024 * 1024;
/** router-queue.md is append-mostly Markdown history; give it a wider bound. */
const ROUTER_QUEUE_MAX_BYTES = 32 * 1024 * 1024;
/** The jobs ledger carries every lifecycle event; the retry-evidence fold reads its tail (as `phm fleet unfed` does). */
const JOBS_TAIL_BYTES = 32 * 1024 * 1024;
const USAGE = `Usage: ashlr fleet launchable [--failover] [--json] [--lane <name>]
Count ready jobs that can start per lane and compare them with free slots.
--failover lists jobs blocked on their preferred lane and eligible alternatives
with free slots. Exit 1 when jobs are blocked, 0 when none are blocked, or 2
when the live verdict is unknown. Alternatives are advisory and per job.
Lane-open ready rows are shared supply for the lanes that accept open
work — never the local lanes, which need an explicit hint. Reads
~/.ashlr-runs/queue (override with ASHLR_RUNS_DIR). When the work-market
inputs (queue/slots.json, models.json, queue/budget-overrides.json,
queue/adaptive.json, HOLD) are readable, each lane replays its surviving
ready rows through the shared market: launchable counts only rows the
market would not reject there, openSupply counts the lane-open rows it
would take, and blocked/scored name the rejection codes — a row whose
queue/run/<job>.diskguard mark is live under dispatchd's disk reuse-only
gate was deferred before market selection, so it never counts and records
the observed disk_guarded code instead — a lane whose
rows the market rejects reads blocked, not supplied, and a hold the
market can see zeroes free before the next status tick. When slots.json
is absent or unreadable the market stays unmeasured: launchable keeps the
prompt-filtered count and blocked/scored/openSupply stay null, the report
flags marketMeasured false, and text mode names the fallback. The report
carries status.json's last_tick as statusAsOf and flags statusFresh false
when the tick is older than two minutes, in the future, missing or not a
dispatchd status document — a stale snapshot is reported as the last
published state, never as live. --lane <name> reports only that lane's
row and verdict — an unknown lane exits 2 — while openRows stays the
fleet-wide lane-open count. Exit 1 if any reported lane has more free
slots than launchable jobs plus lane-open supply on a fresh snapshot;
exit 2 when the verdict is unknown or queue data cannot be read — a
missing, unreadable or invalid status.json names the probed path. The
gate folds read only the newest 32 MiB of metrics/jobs.jsonl and the
report carries ledgerTruncated when older rows were cut.`;

async function read(path: string, optional = false, maxBytes = MAX_BYTES): Promise<string> {
  try {
    const info = await stat(path);
    if (!info.isFile() || info.size > maxBytes) throw new Error('Invalid file');
    return await readFile(path, 'utf8');
  } catch (error) {
    if (optional && (error as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw error;
  }
}

async function exists(path: string, file = false): Promise<boolean> {
  try {
    const info = await stat(path);
    return !file || info.isFile();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' || (error as NodeJS.ErrnoException).code === 'ENOTDIR') return false;
    throw error;
  }
}

const COMMAND = 'phm fleet launchable';

/** Read-only: never changes holds or launches work. */
export async function cmdFleetLaunchable(args: string[]): Promise<number> {
  if (args.includes('--help') || args.includes('-h')) { console.log(USAGE); return 0; }
  // --failover, --json and --lane <name>/--lane=<name> compose in any order;
  // a stray positional, an unknown flag, a missing or repeated --lane value or
  // a repeated --json/--failover keeps the usage refusal. --json still answers
  // with the report envelope — read off raw argv since the refusal can fire
  // before a later --json token is consumed — so a --json consumer never
  // parses the stderr usage text for the verdict.
  let json = false;
  let failover = false;
  let lane: string | null = null;
  let refused = false;
  for (let i = 0; i < args.length && !refused; i++) {
    const arg = args[i]!;
    if (arg === '--json') {
      if (json) refused = true;
      else json = true;
    } else if (arg === '--failover') {
      if (failover) refused = true;
      else failover = true;
    } else if (arg === '--lane') {
      const value = args[i + 1];
      if (lane !== null || value === undefined || value.startsWith('-') || value.trim() === '') refused = true;
      else { lane = value; i += 1; }
    } else if (arg.startsWith('--lane=')) {
      const value = arg.slice('--lane='.length);
      if (lane !== null || value.trim() === '') refused = true;
      else lane = value;
    } else refused = true;
  }
  if (refused) {
    if (args.includes('--json')) console.log(JSON.stringify({ schema: SCHEMA, readOnly: true, error: USAGE.split('\n')[0] }));
    console.error(USAGE);
    return 2;
  }
  const runsDir = process.env.ASHLR_RUNS_DIR || join(homedir(), '.ashlr-runs');
  const queue = join(runsDir, 'queue');
  const statusPath = join(queue, 'status.json');
  const fail = (error: string): number => {
    console.log(json ? JSON.stringify({ schema: SCHEMA, readOnly: true, error }) : error);
    return 2;
  };
  // status.json is the verdict's only required input, so its failure is
  // classified like the sibling fleet reads — a missing file names the
  // probed path and the no-fleet fix, unreadable and invalid name the path —
  // instead of the content-free error a first run dead-ends on.
  let statusText: string;
  try {
    statusText = await read(statusPath);
  } catch (error) {
    const failure = (error as NodeJS.ErrnoException | null)?.code === 'ENOENT' ? 'missing' : 'unreadable';
    return fail(queueStatusFailureMessage(COMMAND, statusPath, failure));
  }
  // The optional queue inputs keep their ''-on-missing contract, but a
  // present file that cannot be read still fails the report — named as
  // queue data, never blamed on the status document.
  let ready: string, skipped: string, routerQueue: string, hold: boolean;
  try {
    [ready, skipped, routerQueue, hold] = await Promise.all([
      read(join(queue, 'ready.tsv'), !failover),
      read(join(queue, 'skipped-empty.tsv'), true),
      read(join(queue, 'router-queue.md'), true, ROUTER_QUEUE_MAX_BYTES),
      exists(join(queue, 'FILLER_HOLD')),
    ]);
  } catch {
    return fail(failover ? `Cannot read queue data under ${queue}: a required input is missing or unreadable.`
      : `Cannot read queue data under ${queue}: an input file exists but cannot be read.`);
  }
  // The market inputs are advisory evidence like lane-starve's: any read
  // failure degrades the replay to unmeasured, never to a wrong answer.
  const soft = (path: string): Promise<string | null> => read(path, true).catch(() => null);
  const [slots, models, budget, adaptive, operatorHold, batchSessions, claudeRecoveries, resourceLive] = await Promise.all([
    soft(join(queue, 'slots.json')),
    soft(join(runsDir, 'models.json')),
    soft(join(queue, 'budget-overrides.json')),
    soft(join(queue, 'adaptive.json')),
    soft(join(runsDir, 'HOLD')),
    // dispatchd's per-job gates read these: Devin scope, recovery-lane
    // exclusion and the API promo->metered cost rewrite.
    soft(join(runsDir, 'bin', 'batch-sessions.json')),
    soft(join(queue, 'claude-recoveries.json')),
    soft(join(runsDir, 'state', 'resource-live.json')),
  ]);
  // dispatchd's _size_hint prompt-file leg, the same read `phm fleet unfed`
  // pays: an envelope-less row's size<= bound lives in its prompt body, and
  // the local/devin scope gates only fire when the market sees it.
  const promptTexts = await readPromptTexts(runsDir, ready || null, routerQueue || null, { read: soft });
  // dispatchd's candidate gate rejects rows whose repo clone or prompt file
  // is missing before the market sees them; without the same verdicts dead
  // rows would count as launchable supply. Undefined off the dispatchd host.
  const admission = await readReadyAdmission(runsDir, ready || null, routerQueue || null);
  // dispatchd's per-job empty-retry lane blocks — the same jobs-ledger fold
  // `phm fleet unfed` replays, from the ledger tail plus each row's own
  // prompt cell, one local origin/HEAD probe per repo and the recent empty
  // attempts' log tails. Undefined off the dispatchd host or without a
  // readable ledger; those rows then score like an unmodelled gate.
  const jobsRead = ready ? await readTail(join(runsDir, 'metrics', 'jobs.jsonl'), JOBS_TAIL_BYTES).catch(() => null) : null;
  const retryBlocks = await readReadyRetryBlocks(runsDir, ready || null, routerQueue || null,
    jobsRead?.text ?? null, { now: Date.now() });
  // dispatchd's job-level empty gate is a pure fold over the same jobs tail:
  // a ready row whose job the gate already declined is dead supply, not a
  // launchable slot — the market replay names the recorded reason instead.
  const emptySkips = jobsRead?.text == null ? undefined : emptyGateSkips(jobsRead.text);
  // dispatchd's coded precheck/dupcheck DONE-NOOP declines are a pure fold
  // over the same jobs tail — the coded skipped_empty/precheck_skip rows
  // the empty-gate fold deliberately excludes — so a ready row whose job
  // the gate already declined is dead supply, not a launchable slot.
  const precheckSkips = jobsRead?.text == null ? undefined : precheckGateSkips(jobsRead.text);
  // dispatchd's ACTIVE_LAUNCHES membership is a pure fold over the same
  // jobs tail: a ready row naming an in-flight job defers as
  // active-attempt on every lane instead of counting as launchable supply.
  const activeAttempts = jobsRead?.text == null ? undefined : activeLaunchJobs(jobsRead.text);
  // dispatchd's duplicate-request deferral — a ready row whose request_hash
  // an ACTIVE_LAUNCHES claim already owns defers every tick, so it is not
  // launchable supply. Same jobs tail plus each row's prompt cell; undefined
  // without a readable ledger.
  const duplicateRequests = jobsRead?.text == null
    ? undefined
    : await readReadyDuplicateRequests(ready || null, routerQueue || null, jobsRead.text);
  // dispatchd's finished-worktree deferral — ~/Projects/ashlrai/wt/<job>
  // marks exempted by queue/keep.txt and supervisor publish receipts — is
  // dispatchd-host state like the candidate gate; undefined off that host.
  const worktrees = await readReadyWorktrees(runsDir, ready || null, routerQueue || null);
  // dispatchd's repo-priority pause — queue/repo-shares.json's per-repo
  // `priority` verdict folded onto the ready rows whose repo_key() the owner
  // paused — is a runs-root read like the dead-supply inputs, so it
  // evaluates on any host with a runs directory; undefined without ready
  // text or share evidence.
  const repoPauses = await readReadyRepoPauses(runsDir, ready || null, routerQueue || null);
  // dispatchd's parent-active deferral — an undone -CR1 recovery child
  // waits every tick while its parent is still active — folds the same
  // jobs tail (ACTIVE_LAUNCHES), the queue/run listing (.reaping) and the
  // dispatchd host's wt/<parent> probe; the ps-derived legs stay
  // unmodelled, so the verdict is a lower bound on dispatchd's wait set.
  // The run listing is optional evidence like the market inputs.
  const runEntries = ready
    ? await readdir(join(queue, 'run')).catch(() => null)
    : null;
  // dispatchd's pre-market dead-supply drops — queue/RETIRED plus
  // router-queue.md RETIRED lines, per-job .publish RESULT receipts and
  // queue/run .batched leases — are runs-root reads like the market
  // inputs, so they evaluate on any host with a runs directory; the same
  // queue/run listing feeds the lease leg. dispatchd's retired() fails
  // closed while router-queue.md is absent, so only the recovery verdicts
  // survive then — the same evidence `phm fleet unfed` replays. The
  // exists probe keeps an absent queue distinct from an empty one: both
  // read as '' above, but only a present file lets the retired/RESULT/
  // .batched legs run.
  const deadJobs = await readReadyDeadJobs(runsDir, ready || null,
    (await exists(join(queue, 'router-queue.md'), true)) ? routerQueue : null, runEntries);
  const recoveryWaits = await readReadyRecoveryWaits(runsDir, ready || null, routerQueue || null,
    runEntries, activeAttempts);
  // dispatchd's fix_main/drain same-target in-flight deferrals rebuild both
  // target sets from `alive` each tick; the replay approximates it with the
  // queue/run .dispatched grace marks and .reaping exclusions plus the
  // runs-root .base records — both listings optional like the market
  // inputs — filtered by the same .rc/RESULT completion evidence; the
  // ps/lsof process legs stay unmodelled, so the verdict can both miss a
  // job only its process proves and keep a released one whose .base the
  // reaper has not collected yet.
  const rootEntries = ready
    ? await readdir(runsDir).catch(() => null)
    : null;
  const targetWaits = await readReadyTargetInflight(runsDir, ready || null, routerQueue || null,
    rootEntries, runEntries);
  // dispatchd's post-choose in-flight deferral — a market-chosen row whose
  // OWN job still sits in alive/reaping/publishing defers every tick;
  // folds the same .reaping/.dispatched marks and .base records the sibling
  // target gate reads, minus jobs whose .publish receipt already carries a
  // RESULT line; the ps/lsof process legs stay unmodelled.
  const inflight = await readReadyInflight(runsDir, ready || null, routerQueue || null,
    rootEntries, runEntries);
  // dispatchd's DONE-NOOP candidate gate — a ready row whose work already
  // landed (a merged_jobs receipt or a terminal_target source/target PR
  // fresh in admission_history's pr_states fold) is removed from the
  // candidate set before the market ranks it, so it is not launchable
  // supply. Same jobs tail plus each surviving row's prompt cell; undefined
  // without a readable ledger.
  const terminalNoops = await readReadyTerminalNoops(ready || null, routerQueue || null,
    jobsRead?.text ?? null, Date.now());
  // dispatchd's launch_hold gate — a ready row whose job still owes
  // launch-failure backoff defers every tick until retry_at, and a row
  // whose bounded launch budget is spent drops out of ready.tsv — folds
  // queue/launch-retries.json keyed by launch_retry_key(job, prompt), a
  // runs-root read plus each row's own prompt cell like the
  // duplicate-request gate; undefined without ready text.
  const launchHolds = await readReadyLaunchHolds(runsDir, ready || null, routerQueue || null,
    { now: Date.now() });
  // dispatchd's precheck park gate — a ready row whose job still sits
  // inside its queue/precheck-parked.json backoff defers every tick, but
  // only while the market re-chooses the lane the park key was minted
  // under; a runs-root read plus each surviving parked row's spec cell
  // and prompt cell, undefined without ready text.
  const parks = await readReadyParks(runsDir, ready || null, routerQueue || null,
    { now: Date.now() });
  // dispatchd's recut admission gate — a phantom-column ready row whose
  // (pr, headSha) identity already merged is not launchable supply, and
  // one whose key a different identity job still holds active defers every
  // tick; folds queue/recut-loop.jsonl plus the same jobs tail
  // (merged_jobs) and ACTIVE_LAUNCHES, undefined without ready text.
  const recuts = await readReadyRecuts(runsDir, ready || null, routerQueue || null,
    jobsRead?.text ?? null, activeAttempts);
  // dispatchd's disk reuse-only mark — queue/run/<job>.diskguard defers a job
  // before market selection, so a surviving row still carrying a live mark is
  // not launchable supply. The same queue/run listing the sibling gates read
  // names the marks; the live runs-volume reading is the fallback gate
  // verdict, with status.json's published disk_free_gb preferred inside the
  // plan. Optional like the market inputs — an unlistable queue/run or an
  // unmeasurable volume leaves the marks unweighed or kept as evidence,
  // never a wrong verdict.
  const diskGuarded = runEntries === null ? null : diskGuardedJobIds(runEntries);
  const diskGate = runEntries === null ? null : await readRunsDiskGate(runsDir).catch(() => null);
  let plan: LaunchablePlan;
  try {
    plan = await planLaunchable(
      {
        statusJson: statusText, readyTsv: ready, routerQueue, skippedEmpty: skipped,
        market: { slots, models, budget, adaptive, hold: operatorHold, batchSessions, claudeRecoveries, resourceLive, promptTexts, admission, retryBlocks, emptySkips, deadJobs, worktrees, activeAttempts, duplicateRequests, repoPauses, recoveryWaits, terminalNoops, precheckSkips, launchHolds, parks, recuts, targetWaits, inflight },
        diskGuarded, diskGate,
      },
      { fillerHold: hold, promptExists: path => exists(path, true), now: Date.now(), failover },
    );
  } catch {
    // planLaunchable throws only on the status document — market-rejected
    // ready rows are counted invalid, never fatal.
    return fail(queueStatusFailureMessage(COMMAND, statusPath, 'invalid'));
  }
  const openRows = plan.openRows;
  // --lane filters only the reported rows and the exit verdict's lane set:
  // the market replay, the freshness/measurement flags and the fleet-wide
  // openRows count stay exactly what the unselected report computed. An
  // unknown lane is an error, never a silent fall back to every lane.
  let rows = plan.lanes;
  let verdictPlan = plan;
  if (lane !== null) {
    const selected = plan.lanes.find(entry => entry.lane === lane);
    if (selected === undefined) {
      return fail(`Unknown lane "${lane}": the dispatcher status snapshot lists ${plan.lanes.map(entry => entry.lane).join(', ') || 'no lanes'}.`);
    }
    rows = [selected];
    verdictPlan = { ...plan, lanes: rows };
  }
  const report = {
    schema: SCHEMA, readOnly: true, fillerHold: hold, openRows,
    statusAsOf: plan.statusAsOf, statusFresh: plan.statusFresh,
    marketMeasured: plan.marketMeasured,
    ledgerTruncated: jobsRead?.truncated === true, lanes: rows,
    ...(lane === null ? {} : { selection: { lane } }),
  };
  if (failover) {
    const jobs = [slots, models, budget, adaptive, operatorHold, batchSessions, claudeRecoveries, resourceLive].includes(null)
      ? null : plan.failover ?? null;
    if (json) console.log(JSON.stringify({ ...report, failover: jobs }));
    else if (jobs === null) console.log('Lane failover unknown. Refresh dispatcher status and check work-market inputs.');
    else if (!jobs.length) console.log('No jobs blocked on their preferred lane.');
    else for (const job of jobs) console.log(`${job.job} (${job.tier}) on ${job.lane}: ${job.reasons.join(', ').replaceAll('_', ' ')}. ${
      job.alternatives.length ? `Alternatives: ${job.alternatives.map(lane => `${lane.lane} (${lane.free} free)`).join(', ')}` : 'No eligible alternative with free capacity.'}`);
    if (!json && plan.statusFresh !== true) {
      console.log(plan.statusAsOf === null
        ? 'Status snapshot age unknown: status.json has no readable last_tick; failover results are historical and the current verdict is unknown.'
        : `Status snapshot is stale or future-dated: last dispatcher tick ${plan.statusAsOf}; failover results are historical and the current verdict is unknown.`);
    }
    return plan.statusFresh !== true || jobs === null ? 2 : jobs.length ? 1 : 0;
  }
  if (json) console.log(JSON.stringify(report));
  else {
    const note = jobsTailNote(jobsRead?.truncated === true, JOBS_TAIL_BYTES);
    const body = rows.map(l => laneText(l)).join('\n') || 'No lanes.';
    console.log([lane === null ? null : `Selected lane: ${lane}`, note, body]
      .filter((part): part is string => part !== null).join('\n'));
    if (openRows > 0) console.log(`${openRows} lane-open row(s) can start on any lane that accepts open work.`);
    // The market replay is fleet-wide: when slots.json or the market inputs
    // were unreadable every lane's launchable/openSupply is the
    // prompt-filtered hint approximation, not a market verdict — name it
    // once, the way lane-starve prints 'blocked unknown' per lane and unfed
    // prints its 'Derived from…' line, so a text reader does not take an
    // approximate count for verified supply.
    if (!plan.marketMeasured && (rows.length > 0 || openRows > 0)) {
      console.log('Work market unmeasured: queue/slots.json or the market inputs were unreadable, so launchable and lane-open counts are prompt-filtered hint counts, not market-verified supply.');
    }
    if (plan.statusFresh === false) {
      console.log(plan.statusAsOf === null
        ? 'Status snapshot age unknown: status.json has no readable last_tick; counts above are the last published state.'
        : `Status snapshot is stale: last dispatcher tick ${plan.statusAsOf}; counts above are the last published state, not live.`);
    }
  }
  return launchableExitCode(verdictPlan);
}

/** One plain clause for a lane's market rejection codes, mirroring lane-starve's top-three tally. */
function laneText(l: LaunchableLane): string {
  const line = `${l.lane}: ${l.launchable} launchable, ${l.free} free slots (${l.running}/${l.target} running)`;
  if (l.blocked === null || Object.keys(l.blocked).length === 0) return line;
  const top = Object.entries(l.blocked)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 3)
    .map(([code, n]) => `${code} ${n}`)
    .join(', ');
  return `${line}; blocked ${top}`;
}
