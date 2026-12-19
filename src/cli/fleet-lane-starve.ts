import { readdir, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { diskGateReading, publishedDiskGate, readRunsDiskGate, type RunsDiskGate } from '../core/fleet/disk-gate.js';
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
import { DISPATCHER_MAX_AGE_MS, StaleDispatcherTickError, diskGuardedJobIds, findStarvedLanes, type StarvedLane } from '../core/fleet/lane-starve.js';
import type { FleetStopCode } from '../core/fleet/fleet-stop.js';
import { readTail } from '../core/metrics/loop-collect.js';
import { readPromptTexts } from '../core/fleet/prompt-texts.js';
import { readReadyAdmission } from '../core/fleet/ready-admission.js';
import { readReadyWorktrees } from '../core/fleet/ready-worktree.js';
import { queueStatusFailureMessage } from '../core/fleet/queue-status-read.js';

export { DISKGUARD_SUFFIX, FILLER_ID, diskGuardedJobIds, findStarvedLanes, type StarvedLane, type StarvedLanes } from '../core/fleet/lane-starve.js';

export const FLEET_LANE_STARVE_SCHEMA = 'fleet.lane-starve.v1';

/**
 * The runs-volume reading behind the `.diskguard` marks — the same
 * verdict `fleet.unfed.v1` reports as `diskGate`, in this schema's
 * snake_case: dispatchd's own published `disk_free_gb` sample when
 * status.json carries it, else the caller's live read. A carried mark is
 * live deferral evidence only while `reuse_only` is not false: on a
 * recovered volume the marks are stale leftovers, not a live block; an
 * unmeasured volume keeps marks as evidence rather than guessing the gate
 * state.
 */
export interface LaneStarveDiskGate {
  /** Runs-volume free space behind the verdict, GB (decimal, dispatchd's unit); null when unmeasured. */
  free_gb: number | null;
  /** The reuse-only threshold `free_gb` was compared against, GB; null when unmeasured. */
  reuse_only_below_gb: number | null;
  /** Whether the volume reads below the reuse-only threshold at read time; null when unmeasured. */
  reuse_only: boolean | null;
}

export interface LaneStarveReport {
  schema: typeof FLEET_LANE_STARVE_SCHEMA;
  readOnly: true;
  filler_hold: boolean;
  /** Lane-open ready rows any lane that accepts open work may take; null when ready.tsv is absent. */
  open_rows: number | null;
  /** The autopilot-filler half of open_rows; null under the same gate as open_rows. */
  open_filler: number | null;
  /** The real-work half of open_rows — lane-open rows that are not filler; null under the same gate as open_rows. */
  open_real: number | null;
  /** Market-evaluated ready rows carrying the dispatcher's .diskguard mark; null when queue/run cannot be listed. */
  disk_guarded_rows: number | null;
  /** The runs-volume reading behind the marks; null when neither the published sample nor a live read measured. */
  disk_gate: LaneStarveDiskGate | null;
  /**
   * The fleet-wide stop this tick's status.json records, in the dispatcher's
   * own codes (`admission_stopped`/`global_admission`, the same verdict
   * fleet.unfed.v1 reports as fleetStop); null when the tick recorded none.
   * An admission_stopped tick suppresses every lane verdict, so `lanes: []`
   * under it is the stop's verdict, not an evaluated all-clear.
   */
  fleet_stop: FleetStopCode | null;
  /** Why the recorded stop fired, from status.json's own fields; null when no stop or no readable detail. */
  fleet_stop_why: string | null;
  /**
   * True when the tick's pause/admission evidence closed fleet admission —
   * the predicate that suppressed every lane verdict. A recorded fleet_stop
   * can be non-null without it (a spent launch budget leaves lanes
   * evaluated), so `lanes: []` is only the stop's verdict when this is true.
   */
  admission_closed: boolean;
  lanes: StarvedLane[];
}

const USAGE = `Usage: ashlr fleet lane-starve [--json]
List lanes running below their launch target (the configured target tightened by the controller's effective_target shed) with work queued, and split each lane's queue/ready.tsv rows into filler and real. Dispatcher rows count toward the lane the work market's hint resolves to; lane-open rows are shared supply reported once as open_rows, split into open_filler and open_real under the same FILLER_ID rule. When the market inputs (queue/slots.json, models.json, queue/budget-overrides.json, queue/adaptive.json, HOLD) are readable, each lane also reports the work-market reason codes its own ready rows are blocked by; blocked and scored stay null when they are not. Each lane also counts its market-evaluated ready rows carrying the dispatcher's .diskguard mark in queue/run/ — jobs its disk reuse-only gate deferred before market selection and has not launched since (the mark clears on launch); diskguarded and disk_guarded_rows stay null when the directory cannot be listed. The report also carries disk_gate, the runs-volume reading (free_gb, reuse_only_below_gb, reuse_only) behind the marks — dispatchd's own published disk_free_gb sample when status.json carries it, else a live statvfs — a carried mark is live deferral evidence only while reuse_only holds, so marks on a recovered volume are stale leftovers, not a live block. Says when queue/FILLER_HOLD exists. Read-only.
Parked rows are not runnable work and are not counted.
Lane alerts honor operator HOLD, dispatcher pause and closed fleet admission; the report's fleet_stop/fleet_stop_why name the recorded stop (admission_stopped or global_admission, the same verdict fleet unfed reports) and its reason, and admission_closed marks the ticks whose pause or admission evidence suppressed every lane verdict — so an empty lanes list under a stop reads as the stop's verdict rather than an evaluated all-clear.
Reads ~/.ashlr-runs (override with ASHLR_RUNS_DIR). Exit 1 when any lane is starved; suppressed lane evaluation or missing, unreadable, invalid or stale dispatcher status exits 2.`;

export interface LaneStarveIo {
  /** Returns file text, or null when the file does not exist. */
  read: (path: string, maxBytes?: number) => Promise<string | null>;
  /** Returns directory entry names, or null when the directory cannot be listed. */
  list?: (dir: string) => Promise<string[] | null>;
  /** Bounded tail read for the jobs ledger the empty-retry fold consumes;
   * absent leaves that evidence unmodelled (the gate stays inert). */
  tail?: (path: string, maxBytes: number) => Promise<{ text: string; truncated: boolean } | null>;
  /** The live runs-volume disk-gate reading behind the .diskguard marks — the fallback when status.json's published disk_free_gb sample is absent; absent leaves only that fallback unmeasured. */
  diskGate?: (runsRoot: string) => Promise<RunsDiskGate>;
}

const MAX_FILE_BYTES = 8 * 1024 * 1024;
/** router-queue.md is append-mostly Markdown history; give it a wider bound. */
const ROUTER_QUEUE_MAX_BYTES = 32 * 1024 * 1024;
const HOLD_MAX_BYTES = 64 * 1024;
/** The jobs ledger carries every lifecycle event; the retry-evidence fold reads its tail (as `phm fleet unfed` does). */
const JOBS_TAIL_BYTES = 32 * 1024 * 1024;

const defaultIo: LaneStarveIo = {
  async read(path, maxBytes = MAX_FILE_BYTES) {
    try {
      const info = await stat(path);
      if (!info.isFile() || info.size > maxBytes) throw new Error('unreadable or over read bound');
      return await readFile(path, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  },
  async list(dir) {
    try {
      return await readdir(dir);
    } catch {
      return null;
    }
  },
  tail: (path, maxBytes) => readTail(path, maxBytes),
  diskGate: readRunsDiskGate,
};

/** One plain clause for a lane's disk-guarded ready rows; unknown when queue/run cannot be listed. */
function diskguardedText(l: StarvedLane): string {
  return l.diskguarded === null ? 'disk-guard unknown' : `disk-guarded ${l.diskguarded}`;
}

/** One plain clause for a lane's blocked reason codes, mirroring fleet unfed's top-three tally. */
function blockedText(l: StarvedLane): string {
  if (l.blocked === null) return 'blocked unknown';
  if (l.scored === 0) return 'no market rows scored';
  const top = Object.entries(l.blocked)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 3)
    .map(([code, n]) => `${code} ${n}`)
    .join(', ');
  return `blocked ${top}`;
}

const COMMAND = 'phm fleet lane-starve';

/** Read-only: never changes holds or launches work. */
export async function cmdFleetLaneStarve(args: string[], io: LaneStarveIo = defaultIo): Promise<number> {
  if (args.includes('--help') || args.includes('-h')) {
    console.log(USAGE);
    return 0;
  }
  if (args.length > 1 || (args.length === 1 && args[0] !== '--json')) {
    // --json still answers with the report envelope — read off raw argv since
    // the refusal can fire before a later --json token is consumed — so a
    // --json consumer never parses the stderr usage text for the verdict.
    if (args.includes('--json')) console.log(JSON.stringify({ schema: FLEET_LANE_STARVE_SCHEMA, readOnly: true, error: USAGE.split('\n')[0] }));
    console.error(USAGE);
    return 2;
  }
  const json = args[0] === '--json';
  const root = process.env.ASHLR_RUNS_DIR || join(homedir(), '.ashlr-runs');
  const queue = join(root, 'queue');
  const statusPath = join(queue, 'status.json');
  const fail = (error: string): number => {
    console.log(json ? JSON.stringify({ schema: FLEET_LANE_STARVE_SCHEMA, readOnly: true, error }) : error);
    return 2;
  };
  // status.json is the report's only required input, so its failure is
  // classified like the sibling fleet reads — a missing file names the
  // probed path and the no-fleet fix, unreadable and invalid name the path —
  // instead of the content-free error a first run dead-ends on. ready.tsv
  // and router-queue.md join the optional market inputs: an unreadable one
  // degrades to unknown, never a wrong answer. FILLER_HOLD keeps its
  // required read because reporting filler_hold:false for an unreadable
  // hold file would claim no hold exists.
  const optional = (path: string, maxBytes?: number) => io.read(path, maxBytes).catch(() => null);
  let status: string | null;
  try {
    status = await io.read(statusPath);
  } catch {
    return fail(queueStatusFailureMessage(COMMAND, statusPath, 'unreadable'));
  }
  if (status === null) return fail(queueStatusFailureMessage(COMMAND, statusPath, 'missing'));
  let hold: string | null;
  try {
    hold = await io.read(join(queue, 'FILLER_HOLD'));
  } catch {
    return fail(`Cannot read queue data: ${join(queue, 'FILLER_HOLD')} exists but cannot be read.`);
  }
  let operatorHold: string | null;
  try {
    operatorHold = await io.read(join(root, 'HOLD'), HOLD_MAX_BYTES);
  } catch {
    return fail('Cannot read the runs directory HOLD file.');
  }
  const [ready, routerQueue, slots, models, budget, adaptive, batchSessions, claudeRecoveries, resourceLive, runEntries, rootEntries, gate] = await Promise.all([
    optional(join(queue, 'ready.tsv')),
    optional(join(queue, 'router-queue.md'), ROUTER_QUEUE_MAX_BYTES),
    optional(join(queue, 'slots.json')),
    optional(join(root, 'models.json')),
    optional(join(queue, 'budget-overrides.json')),
    optional(join(queue, 'adaptive.json')),
    // dispatchd's per-job gates read these: Devin scope, recovery-lane
    // exclusion and the API promo->metered cost rewrite.
    optional(join(root, 'bin', 'batch-sessions.json')),
    optional(join(queue, 'claude-recoveries.json')),
    optional(join(root, 'state', 'resource-live.json')),
    // The .diskguard marks are optional diagnostics like the market
    // inputs: an unlistable queue/run degrades the counts to null.
    io.list ? io.list(join(queue, 'run')).catch(() => null) : Promise.resolve(null),
    // The runs-root listing carries the .base worktree records the
    // fix_main/drain in-flight gate reads; unlistable degrades that leg
    // the same way.
    io.list ? io.list(root).catch(() => null) : Promise.resolve(null),
    // The live runs-volume reading behind the marks is optional evidence
    // too: a caller without the capability leaves only the published
    // sample, and a failed read degrades the same way rather than guessing
    // the gate state.
    io.diskGate ? io.diskGate(root).catch(() => null) : Promise.resolve(null),
  ]);
  // status.json's admission block publishes disk_free_gb — the runs-volume
  // sample dispatchd froze at process start, the figure its reuse-only
  // verdict derives from. Prefer it over the live read so disk_gate names
  // the gate dispatchd is actually running; the daemon's verdict stays
  // frozen while the volume moves, so a fresh statvfs can disagree with it
  // in both directions. The live reading stays the fallback when the
  // snapshot carries no usable figure.
  const reportGate = publishedDiskGate(status) ?? gate;
  // dispatchd's _size_hint prompt-file leg, the same read `phm fleet unfed`
  // pays: an envelope-less row's size<= bound lives in its prompt body, and
  // the local/devin scope gates only fire when the market sees it. Optional
  // like the other market inputs — an unreadable prompt degrades that row to
  // unbounded, never fails the report.
  const promptTexts = await readPromptTexts(root, ready, routerQueue, {
    read: path => io.read(path).catch(() => null),
  });
  // dispatchd's candidate gate rejects rows whose repo clone or prompt file
  // is missing before the market sees them; without the same verdicts dead
  // rows would count as lane supply. Undefined off the dispatchd host.
  const admission = await readReadyAdmission(root, ready, routerQueue);
  // dispatchd's per-job empty-retry lane blocks — the same jobs-ledger fold
  // `phm fleet unfed` replays. Undefined off the dispatchd host or without a
  // tail reader/ledger; those rows then score like an unmodelled gate.
  const jobsRead = io.tail && ready !== null
    ? await io.tail(join(root, 'metrics', 'jobs.jsonl'), JOBS_TAIL_BYTES).catch(() => null)
    : null;
  const retryBlocks = await readReadyRetryBlocks(root, ready, routerQueue,
    jobsRead?.text ?? null, { now: Date.now() });
  // dispatchd's job-level empty gate is a pure fold over the same jobs tail:
  // each ready row whose job the gate already declined is dead supply, so
  // the market replay names the recorded reason instead of feedable slots.
  const emptySkips = jobsRead?.text == null ? undefined : emptyGateSkips(jobsRead.text);
  // dispatchd's coded precheck/dupcheck DONE-NOOP declines are a pure fold
  // over the same jobs tail — the coded skipped_empty/precheck_skip rows
  // the empty-gate fold deliberately excludes — so a ready row whose job
  // the gate already declined is dead supply, not lane supply.
  const precheckSkips = jobsRead?.text == null ? undefined : precheckGateSkips(jobsRead.text);
  // dispatchd's ACTIVE_LAUNCHES membership is a pure fold over the same
  // jobs tail: a ready row naming an in-flight job defers as
  // active-attempt on every lane instead of counting as lane supply.
  const activeAttempts = jobsRead?.text == null ? undefined : activeLaunchJobs(jobsRead.text);
  // dispatchd's duplicate-request deferral — a ready row whose request_hash
  // an ACTIVE_LAUNCHES claim already owns defers every tick, so it is not
  // lane supply. Same jobs tail plus each row's prompt cell; undefined
  // without a readable ledger.
  const duplicateRequests = jobsRead?.text == null
    ? undefined
    : await readReadyDuplicateRequests(ready, routerQueue, jobsRead.text);
  // dispatchd's pre-market dead-supply drops — RETIRED listings, RESULT
  // receipts and .batched leases — are runs-root reads like the other gate
  // inputs; the same queue/run listing feeds the lease leg, and an absent
  // router-queue.md holds the retired check fail-closed so only the
  // recovery verdicts survive — the same evidence `phm fleet unfed`
  // replays.
  const deadJobs = await readReadyDeadJobs(root, ready, routerQueue, runEntries);
  // dispatchd's finished-worktree deferral — ~/Projects/ashlrai/wt/<job>
  // marks exempted by queue/keep.txt and supervisor publish receipts — is
  // dispatchd-host state like the candidate gate; undefined off that host.
  const worktrees = await readReadyWorktrees(root, ready, routerQueue);
  // dispatchd's repo-priority pause — queue/repo-shares.json's per-repo
  // `priority` verdict folded onto the ready rows whose repo_key() the owner
  // paused — is a runs-root read like the dead-supply inputs, so it
  // evaluates on any host with a runs directory; undefined without ready
  // text or share evidence.
  const repoPauses = await readReadyRepoPauses(root, ready, routerQueue);
  // dispatchd's parent-active deferral — an undone -CR1 recovery child
  // waits every tick while its parent is still active — folds the same
  // jobs tail (ACTIVE_LAUNCHES), the queue/run listing (.reaping) and the
  // dispatchd host's wt/<parent> probe; the ps-derived legs stay
  // unmodelled, so the verdict is a lower bound on dispatchd's wait set.
  const recoveryWaits = await readReadyRecoveryWaits(root, ready, routerQueue, runEntries, activeAttempts);
  // dispatchd's DONE-NOOP candidate gate — a ready row whose work already
  // landed (a merged_jobs receipt or a terminal_target source/target PR
  // fresh in admission_history's pr_states fold) is removed from the
  // candidate set before the market ranks it, so it is not lane supply.
  // Same jobs tail plus each surviving row's prompt cell; undefined without
  // a readable ledger.
  const terminalNoops = await readReadyTerminalNoops(ready, routerQueue, jobsRead?.text ?? null, Date.now());
  // dispatchd's launch_hold gate — a ready row whose job still owes
  // launch-failure backoff defers every tick until retry_at, and a row
  // whose bounded launch budget is spent drops out of ready.tsv — folds
  // queue/launch-retries.json keyed by launch_retry_key(job, prompt), a
  // runs-root read plus each row's own prompt cell like the
  // duplicate-request gate; undefined without ready text.
  const launchHolds = await readReadyLaunchHolds(root, ready, routerQueue, { now: Date.now() });
  // dispatchd's precheck park gate — a ready row whose job still sits
  // inside its queue/precheck-parked.json backoff defers every tick, but
  // only while the market re-chooses the lane the park key was minted
  // under; a runs-root read plus each surviving parked row's spec cell
  // and prompt cell, undefined without ready text.
  const parks = await readReadyParks(root, ready, routerQueue, { now: Date.now() });
  // dispatchd's recut admission gate — a phantom-column ready row whose
  // (pr, headSha) identity already merged is not lane supply, and one
  // whose key a different identity job still holds active defers every
  // tick; folds queue/recut-loop.jsonl plus the same jobs tail
  // (merged_jobs) and ACTIVE_LAUNCHES, undefined without ready text.
  const recuts = await readReadyRecuts(root, ready, routerQueue, jobsRead?.text ?? null, activeAttempts);
  // dispatchd's fix_main/drain same-target in-flight deferrals rebuild both
  // target sets from `alive` each tick; the replay approximates it with the
  // queue/run .dispatched grace marks and .reaping exclusions plus the
  // runs-root .base records, filtered by the same .rc/RESULT completion
  // evidence; the ps/lsof process legs stay unmodelled.
  const targetWaits = await readReadyTargetInflight(root, ready, routerQueue, rootEntries, runEntries);
  // dispatchd's post-choose in-flight deferral — a market-chosen row whose
  // OWN job still sits in alive/reaping/publishing defers every tick;
  // folds the same .reaping/.dispatched marks and .base records the sibling
  // target gate reads, minus jobs whose .publish receipt already carries a
  // RESULT line; the ps/lsof process legs stay unmodelled.
  const inflight = await readReadyInflight(root, ready, routerQueue, rootEntries, runEntries);
  let report: LaneStarveReport;
  try {
    const { lanes, openRows, openFiller, openReal, diskGuardedRows, fleetStop, fleetStopWhy, admissionClosed } = findStarvedLanes(status, ready, routerQueue, Date.now(), {
      slots, models, budget, adaptive, hold: operatorHold,
      batchSessions, claudeRecoveries, resourceLive, promptTexts, admission, retryBlocks, emptySkips, deadJobs, worktrees, activeAttempts, duplicateRequests, repoPauses, recoveryWaits, terminalNoops, precheckSkips, launchHolds, parks, recuts, targetWaits, inflight,
    }, runEntries === null ? null : diskGuardedJobIds(runEntries));
    report = {
      schema: FLEET_LANE_STARVE_SCHEMA,
      readOnly: true,
      filler_hold: hold !== null,
      open_rows: openRows,
      open_filler: openFiller,
      open_real: openReal,
      disk_guarded_rows: diskGuardedRows,
      disk_gate: reportGate === null ? null : {
        free_gb: reportGate.freeGb,
        reuse_only_below_gb: reportGate.reuseOnlyBelowGb,
        reuse_only: reportGate.reuseOnly,
      },
      fleet_stop: fleetStop,
      fleet_stop_why: fleetStopWhy,
      admission_closed: admissionClosed,
      lanes,
    };
  } catch (error) {
    // A status whose last_tick cannot support a live verdict is not an
    // invalid document — the dispatcher is not publishing fresh status, so
    // the message keeps the freshness wording instead of the invalid one.
    return fail(error instanceof StaleDispatcherTickError
      ? `Cannot read current lane status: ${statusPath} has no usable last_tick — expected a dispatcher tick at most ${Math.round(DISPATCHER_MAX_AGE_MS / 1000)} seconds old.`
      : queueStatusFailureMessage(COMMAND, statusPath, 'invalid'));
  }
  if (json) console.log(JSON.stringify(report));
  else {
    for (const l of report.lanes) {
      const ready = l.ready === null ? 'unknown' : `${l.ready} = ${l.filler} filler + ${l.real} real`;
      console.log(`${l.lane}: ${l.running}/${l.target} running, ${l.queued} queued; ready ${ready}; ${blockedText(l)}; ${diskguardedText(l)}`);
    }
    // A recorded fleet stop is the tick's own verdict: when admission_closed
    // held, every lane verdict was suppressed, so an empty lane list there is
    // the stop's answer, never an evaluated all-clear — the same rule the
    // JSON fields document. A spent launch budget (global_admission) can
    // leave lanes evaluated, so the suppression claim rides on
    // admission_closed itself, and 'No starved lanes.' still prints for an
    // evaluated empty list.
    if (report.fleet_stop !== null) {
      const why = report.fleet_stop_why;
      const suppressed = report.admission_closed ? '; lane verdicts suppressed' : '';
      console.log(report.fleet_stop === 'admission_stopped'
        ? `Fleet admission stopped${why === null ? '' : ` (${why})`}: the launch gate kept this tick's work from starting${suppressed}.`
        : `Fleet admission closed${why === null ? ' at the global cap or launch budget' : ` (${why})`}: the fleet cap or launch budget was spent this tick${suppressed}.`);
    }
    if (report.lanes.length === 0 && !report.admission_closed) console.log('No starved lanes.');
    if (report.open_rows !== null && report.open_rows > 0) {
      console.log(`${report.open_rows} lane-open row(s) can run on any lane (${report.open_filler} filler + ${report.open_real} real).`);
    }
    if (report.disk_guarded_rows !== null && report.disk_guarded_rows > 0) {
      // A carried mark is live deferral evidence only while dispatchd's
      // reuse-only verdict still holds — judged against the published
      // disk_free_gb sample when status.json carries it, else the live
      // read: the gate writes the mark when it defers a job but leaves it
      // in place after recovery until the job launches, so under an
      // inactive verdict the marks are stale leftovers, not a live block.
      // An unmeasured or absent gate keeps marks as evidence — dispatchd's
      // fail-closed read.
      console.log(reportGate?.reuseOnly === false
        ? `Disk guard: ${report.disk_guarded_rows} waiting row(s) still carry queue/run/*.diskguard marks${diskGateReading(reportGate)}, but that reading is at/above the reuse-only threshold — the marks are stale leftovers, not a live block; each clears when its job launches.`
        : `Disk guard: ${report.disk_guarded_rows} waiting row(s) carry queue/run/*.diskguard — dispatchd's mark for jobs its disk reuse-only gate deferred before market selection; the mark clears when the job launches.`);
    }
    if (report.filler_hold) console.log('FILLER_HOLD is set: filler is held.');
  }
  return report.admission_closed ? 2 : report.lanes.length > 0 ? 1 : 0;
}
