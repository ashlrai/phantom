/**
 * core/fleet/autopilot.ts — one bounded fleet autopilot planning cycle
 * (RQ-SWE3-AUTOPILOT-1). Reads queue/slots/admission state, computes lane
 * utilization against targets, picks the single highest-leverage gap and
 * emits exactly one proposed action. READ-ONLY: this module never writes,
 * launches, holds or merges anything; the proposal is advisory for the
 * leader loop to review. `phm fleet autopilot --once --json` is the verb.
 *
 * Sources, all local and bounded: queue/status.json (admission + per-lane
 * running/target/queued/held via explainFleetAdmission), queue/ready.tsv
 * plus metrics/jobs.jsonl (ready/parked supply and parked dependency rows
 * via readFleetQueue with depDetail), and queue/slots.json (lane targets,
 * floors, ceilings and holds via readLaneTargets), and HOLD (operator lane
 * holds). When the dispatcher's market inputs are readable — the same
 * slots.json/models.json/budget-overrides.json/adaptive.json/router-queue.md
 * set `phm fleet unfed` replays — the planner also scores each lane's hinted
 * ready rows through the shared work market, so a starved-lane gap counts
 * only rows the market would not reject there (a quota-exhausted or
 * capability-less lane is blocked, not starved). An optional --repo pass
 * adds the read-only `gh pr list` rebase-coverage read so uncovered
 * conflicting bridge PRs can outrank local gaps; without --repo that gap
 * class is simply unmeasured, never guessed.
 *
 * Gap severity order (highest leverage first): uncovered-conflicts
 * (finished work blocked at the last mile), starved-lane (queued work that
 * cannot get slots), stale-parked-deps (met gates never unparked), then
 * missing-restock (free slots with no ready supply). The planner emits the
 * full ranked gap list plus exactly one action for the top gap — even when
 * the honest answer is no-op (capacity-bound, admission-closed, dispatch-stall).
 */
import { readdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { explainFleetAdmission, type FleetAdmissionReport } from '../../cli/fleet-admission.js';
import { readTail } from '../metrics/loop-collect.js';
import { emptyGateSkips, precheckGateSkips, readReadyRetryBlocks } from './empty-retry.js';
import { readPromptTexts } from './prompt-texts.js';
import { readReadyAdmission } from './ready-admission.js';
import { readReadyDeadJobs } from './ready-dead.js';
import { readReadyWorktrees } from './ready-worktree.js';
import { activeLaunchJobs } from './active-attempts.js';
import { readReadyDuplicateRequests } from './duplicate-request.js';
import { readReadyRepoPauses } from './ready-repo-pause.js';
import { readReadyRecoveryWaits } from './ready-recovery-wait.js';
import { readReadyTerminalNoops } from './ready-terminal.js';
import { readReadyLaunchHolds } from './ready-launch-hold.js';
import { readReadyParks } from './ready-precheck-park.js';
import { readReadyRecuts } from './ready-recut.js';
import { readReadyTargetInflight } from './ready-target-inflight.js';
import { readReadyInflight } from './ready-inflight.js';
import { readyHints } from './unfed-capacity.js';
import { readFleetQueue, readSource, type FleetQueueV1, type Source } from './runs-parked-queue.js';
import { clampLocalTarget, LOCAL_LANE } from './local-capacity.js';
import { laneLaunchTarget } from './lane-launch-target.js';
import { readLaneTargets, type LaneTargetsV1 } from './runs-lane-targets.js';
import { readRebaseStatus } from './rebase-status.js';
import {
  admissionLocalGates, derivedRowCodes, marketContext, marketLaneView, LOCAL_LANES,
  type ReadyMarketRow, type UnfedMarketInputs,
} from './unfed-market.js';

const DISPATCHER_MAX_AGE_MS = 60_000; // Two 30-second dispatcher ticks.
const MAX_HOLD_BYTES = 64 * 1024;
/** ready.tsv bound — the same window readFleetQueue applies to the file. */
const MARKET_READY_MAX_BYTES = 2 * 1024 * 1024;
/** router-queue.md is append-mostly Markdown history; give it a wider bound (as `phm fleet unfed` does). */
const MARKET_ROUTER_QUEUE_MAX_BYTES = 32 * 1024 * 1024;
/** slots/models/budget/adaptive are small dispatcher projections. */
const MARKET_FILE_MAX_BYTES = 8 * 1024 * 1024;
/** The jobs ledger carries every lifecycle event; the retry-evidence fold reads its tail (as `phm fleet unfed` does). */
const MARKET_JOBS_TAIL_BYTES = 32 * 1024 * 1024;

export const FLEET_AUTOPILOT_SCHEMA = 'fleet.autopilot.v1';
/** A lane is over-deep (holdable at the cap) when its READY depth exceeds target × this factor. */
export const AUTOPILOT_OVER_DEEP_FACTOR = 3;
/** Proposed rebase jobs per cycle are capped so a huge backlog stays reviewable. */
export const AUTOPILOT_MAX_PROPOSED = 20;

export type RebaseSource = 'unconfigured' | 'ok' | 'partial' | 'degraded';
export interface AutopilotSources { status: Source; queue: Source; slots: Source; rebase: RebaseSource }

/** Per-repo rebase coverage, reduced from readRebaseStatus to what the planner needs. */
export interface AutopilotRebaseRepo {
  repo: string;
  source: 'ok' | 'truncated' | 'unavailable';
  /** Open conflicting bridge PRs; null when the repo read was unavailable. */
  conflicting: number | null;
  /** Conflicting PRs with no rebase job for the current head — enqueue this many. */
  uncovered: number | null;
  /** Conflicting PRs whose only rebase jobs target a stale head — rebase is due again. */
  staleHeadOnly: number | null;
}

/**
 * Work-market evidence for the launchable replay: the raw input texts the
 * shared market port parses (`phm fleet unfed` reads the same files) plus the
 * deduped runnable ready rows. When present and slots.json parses, each lane's
 * hinted rows are scored through `derivedRowCodes`, so starvation counts only
 * rows the market would not reject on that lane. Absent or null leaves
 * starvation on the queue's ready count — market-unmeasured stays the
 * status-quo approximation, never a guessed zero.
 */
export interface FleetAutopilotMarket {
  /** Raw market inputs and the evaluation instant (epoch ms) for adaptive-signal freshness. */
  inputs: UnfedMarketInputs;
  /** Runnable ready rows with resolved market requirements, first row per job id. */
  rows: ReadyMarketRow[];
  /** status.json per-lane `healthy` flags — the dispatcher's local-executor verdict (omlx). */
  healthy?: ReadonlyMap<string, boolean>;
}

export interface FleetAutopilotState {
  generatedAt: string;
  sources: AutopilotSources;
  admission: FleetAdmissionReport | null;
  /** Fresh dispatcher verdicts that defer both routine and critical work. */
  quotaDeferredLanes?: ReadonlySet<string>;
  queue: FleetQueueV1 | null;
  slots: LaneTargetsV1 | null;
  /** Market replay inputs; null/absent when the ready read or slots.json was not verifiably readable. */
  market?: FleetAutopilotMarket | null;
  /** Lane names from a readable operator HOLD file, if available. */
  operatorHolds?: ReadonlySet<string>;
  /** Local workers memory allows right now (phm local capacity); null/absent when unknown, which leaves the lane target alone. */
  /** Additional local workers that fit in currently free memory. */
  localWorkers?: number | null;
  /** Null when no --repo was passed. */
  rebase: AutopilotRebaseRepo[] | null;
}

export interface AutopilotReadDeps {
  /** Returns queue/status.json text; rejects ENOENT for a missing file. */
  statusText?: (path: string) => Promise<string>;
  queue?: (opts: { runsDir: string; depDetail: boolean }) => Promise<FleetQueueV1>;
  slots?: (opts: { runsDir: string }) => Promise<LaneTargetsV1>;
  /** Additional local workers that fit in free memory. */
  localWorkers?: () => Promise<number | null>;
  rebase?: typeof readRebaseStatus;
  now?: () => Date;
}

function hasAdmissionDecision(admit: unknown, decision: unknown): boolean {
  if (admit === undefined) return decision === 'admit' || decision === 'stop';
  if (typeof admit !== 'boolean') return false;
  return decision === undefined || decision === (admit ? 'admit' : 'stop');
}

/** Assemble every local input; each source degrades independently, never throws. */
export async function readFleetAutopilotState(
  opts: { runsDir?: string; repos?: string[] } & AutopilotReadDeps = {},
): Promise<FleetAutopilotState> {
  const runsDir = opts.runsDir ?? join(homedir(), '.ashlr-runs');
  const now = opts.now ?? (() => new Date());
  const [status, queue, slots, rebase, localWorkers, holds, marketFiles] = await Promise.all([
    (async (): Promise<{ source: Source; report: FleetAdmissionReport | null; tick?: number; healthy?: Map<string, boolean>; quotaDeferredLanes?: Set<string>; localGates?: ReturnType<typeof admissionLocalGates> }> => {
      try {
        const text = await (opts.statusText ?? ((path) => readFile(path, 'utf8')))(join(runsDir, 'queue', 'status.json'));
        const snapshot = JSON.parse(text);
        const tick = typeof snapshot?.last_tick === 'string' ? Date.parse(snapshot.last_tick) : NaN;
        const admission = snapshot?.admission;
        // dispatchd's codex-local gate verdicts (local_mid, local_mid_cap,
        // codex_local_healthy) ride the admission block; the replay applies
        // them to codex-local rows like dispatchd's own market loop.
        const localGates = admissionLocalGates(admission, snapshot?.last_tick);
        // The dispatcher's per-lane `healthy` flag gates local executors
        // (omlx) in the market replay; absent or non-boolean stays unknown.
        const healthy = new Map<string, boolean>();
        const laneRows = snapshot?.lanes;
        if (typeof laneRows === 'object' && laneRows !== null) {
          for (const [name, row] of Object.entries(laneRows)) {
            const flag = typeof row === 'object' && row !== null
              ? (row as Record<string, unknown>).healthy : undefined;
            if (typeof flag === 'boolean') healthy.set(name, flag);
          }
        }
        if (!hasAdmissionDecision(admission?.admit, admission?.decision) ||
            (admission.ts !== undefined && admission.ts !== snapshot.last_tick)) {
          return { source: 'degraded', report: null, healthy, localGates };
        }
        const report = explainFleetAdmission(snapshot);
        const quotaDeferredLanes = new Set<string>();
        if (typeof admission?.ts === 'string') {
          for (const { lane } of report.lanes) {
            const quota = snapshot.admission.lanes?.[lane];
            if (quota?.routine?.admit === false && quota?.critical?.admit === false) quotaDeferredLanes.add(lane);
          }
        }
        return { source: 'healthy', report, tick, healthy, quotaDeferredLanes, localGates };
      } catch (error) {
        return { source: (error as NodeJS.ErrnoException)?.code === 'ENOENT' ? 'missing' : 'degraded', report: null };
      }
    })(),
    (opts.queue ?? ((o) => readFleetQueue(o)))({ runsDir, depDetail: true })
      // The planner consumes the ready/parked supply; the precheck-skip tail is
      // auxiliary and never downgrades the queue source here.
      .then((view): { source: Source; view: FleetQueueV1 | null } => ({
        source: view.sources.ready, view,
      }))
      .catch((): { source: Source; view: FleetQueueV1 | null } => ({ source: 'degraded', view: null })),
    (opts.slots ?? ((o) => readLaneTargets(o)))({ runsDir })
      .then((view): { source: Source; view: LaneTargetsV1 } => ({ source: view.sourceState, view }))
      .catch((): { source: Source; view: LaneTargetsV1 | null } => ({ source: 'degraded', view: null })),
    (async (): Promise<{ source: RebaseSource; repos: AutopilotRebaseRepo[] | null }> => {
      const repos = opts.repos ?? [];
      if (repos.length === 0) return { source: 'unconfigured', repos: null };
      try {
        const report = await (opts.rebase ?? readRebaseStatus)(repos, runsDir, now());
        const rows: AutopilotRebaseRepo[] = report.repos.map((row) => ({
          repo: row.repo,
          source: row.source === 'ok' || row.source === 'truncated' ? row.source : 'unavailable',
          conflicting: row.summary?.conflicting ?? null,
          uncovered: row.summary === null ? null : (row.summary.coverage?.uncovered ?? null),
          staleHeadOnly: row.summary === null ? null : (row.summary.coverage?.staleHeadOnly ?? null),
        }));
        const ok = rows.filter((row) => row.source === 'ok').length;
        return { source: ok === rows.length ? 'ok' : ok === 0 ? 'degraded' : 'partial', repos: rows };
      } catch {
        return { source: 'degraded', repos: null };
      }
    })(),
    opts.localWorkers?.().catch(() => null),
    readSource(join(runsDir, 'HOLD'), MAX_HOLD_BYTES, false),
    // The work-market replay inputs — the same files `phm fleet unfed`
    // reads. Every one is optional: a missing or over-bound file degrades its
    // slice (or the whole replay when slots.json will not parse), never to a
    // wrong eligibility verdict.
    Promise.all([
      readSource(join(runsDir, 'queue', 'ready.tsv'), MARKET_READY_MAX_BYTES, false),
      readSource(join(runsDir, 'queue', 'router-queue.md'), MARKET_ROUTER_QUEUE_MAX_BYTES, false),
      readSource(join(runsDir, 'queue', 'slots.json'), MARKET_FILE_MAX_BYTES, false),
      readSource(join(runsDir, 'models.json'), MARKET_FILE_MAX_BYTES, false),
      readSource(join(runsDir, 'queue', 'budget-overrides.json'), MARKET_FILE_MAX_BYTES, false),
      readSource(join(runsDir, 'queue', 'adaptive.json'), MARKET_FILE_MAX_BYTES, false),
      // dispatchd's per-job gates read these: Devin scope, recovery-lane
      // exclusion and the API promo->metered cost rewrite.
      readSource(join(runsDir, 'bin', 'batch-sessions.json'), MARKET_FILE_MAX_BYTES, false),
      readSource(join(runsDir, 'queue', 'claude-recoveries.json'), MARKET_FILE_MAX_BYTES, false),
      readSource(join(runsDir, 'state', 'resource-live.json'), MARKET_FILE_MAX_BYTES, false),
      // dispatchd's empty_retry_blocks reads the same ledger for its
      // per-job lane blocks; a tail read like `phm fleet unfed`'s claims fold.
      readTail(join(runsDir, 'metrics', 'jobs.jsonl'), MARKET_JOBS_TAIL_BYTES)
        .then((read): { state: Source; text: string } => ({
          state: read === null ? 'missing' : 'healthy', text: read?.text ?? '',
        })),
    ]),
  ]);
  const generatedAt = now();
  const [readyMarket, routerQueueMd, slotsMarket, modelsMarket, budgetMarket, adaptiveMarket, batchSessions, claudeRecoveries, resourceLive, jobsMarket] = marketFiles;
  const age = generatedAt.getTime() - (status.tick ?? NaN);
  const fresh = age >= 0 && age <= DISPATCHER_MAX_AGE_MS;
  // dispatchd's _size_hint prompt-file leg, the same read `phm fleet unfed`
  // pays: an envelope-less row's size<= bound lives in its prompt body, and
  // the local/devin scope gates only fire when the market sees it. Runs only
  // on a verified-complete ready.tsv read, like the replay itself.
  const promptTexts = readyMarket.state === 'healthy'
    ? await readPromptTexts(runsDir, readyMarket.text, routerQueueMd.text || null, {
        read: async path => {
          const source = await readSource(path, MARKET_FILE_MAX_BYTES, false);
          return source.state === 'healthy' ? source.text : null;
        },
      })
    : null;
  // dispatchd's candidate gate rejects rows whose repo clone or prompt file
  // is missing before the market sees them; without the same verdicts dead
  // rows would read as launchable supply. Undefined off the dispatchd host.
  const admission = readyMarket.state === 'healthy'
    ? await readReadyAdmission(runsDir, readyMarket.text, routerQueueMd.text || null)
    : null;
  // dispatchd's per-job empty-retry lane blocks — the same jobs-ledger fold
  // `phm fleet unfed` replays. Undefined off the dispatchd host or without
  // a verifiably readable ledger/ready pair; those rows then score exactly
  // like an unmodelled gate.
  const retryBlocks = readyMarket.state === 'healthy'
    ? await readReadyRetryBlocks(runsDir, readyMarket.text, routerQueueMd.text || null,
        jobsMarket.state === 'healthy' ? jobsMarket.text : null, { now: generatedAt.getTime() })
    : null;
  // dispatchd's job-level empty gate is a pure fold over the same jobs tail:
  // a ready row whose job the gate already declined is dead supply, not
  // feedable capacity. Undefined without a verifiably readable ledger.
  const emptySkips = readyMarket.state === 'healthy' && jobsMarket.state === 'healthy'
    ? emptyGateSkips(jobsMarket.text)
    : null;
  // dispatchd's coded precheck/dupcheck DONE-NOOP declines are a pure fold
  // over the same jobs tail — the coded skipped_empty/precheck_skip rows
  // the empty-gate fold deliberately excludes — so a ready row whose job
  // the gate already declined is dead supply, not feedable capacity.
  // Undefined without a verifiably readable ledger.
  const precheckSkips = readyMarket.state === 'healthy' && jobsMarket.state === 'healthy'
    ? precheckGateSkips(jobsMarket.text)
    : null;
  // dispatchd's ACTIVE_LAUNCHES membership is a pure fold over the same
  // jobs tail — no probes — so a ready row naming an in-flight job reads
  // active-attempt instead of feedable supply. Undefined without a
  // verifiably readable ledger.
  const activeAttempts = readyMarket.state === 'healthy' && jobsMarket.state === 'healthy'
    ? activeLaunchJobs(jobsMarket.text)
    : null;
  // dispatchd's duplicate-request deferral — a ready row whose request_hash
  // an ACTIVE_LAUNCHES claim already owns defers every tick — folds the same
  // jobs tail plus each row's own prompt cell; undefined without a
  // verifiably readable ledger pair, like the other ledger gates.
  const duplicateRequests = readyMarket.state === 'healthy' && jobsMarket.state === 'healthy'
    ? await readReadyDuplicateRequests(readyMarket.text, routerQueueMd.text || null, jobsMarket.text)
    : null;
  // dispatchd's pre-market dead-supply drops — RETIRED listings, RESULT
  // receipts and .batched leases — are runs-root reads like the other gate
  // inputs; the queue/run listing feeds the lease leg and stays optional.
  // The same listing feeds the parent-active deferral's .reaping leg.
  const runEntries = readyMarket.state === 'healthy'
    ? await readdir(join(runsDir, 'queue', 'run')).catch(() => null)
    : null;
  const deadJobs = readyMarket.state === 'healthy'
    ? await readReadyDeadJobs(runsDir, readyMarket.text, routerQueueMd.text || null, runEntries)
    : null;
  // dispatchd's finished-worktree deferral — ~/Projects/ashlrai/wt/<job>
  // marks exempted by queue/keep.txt and supervisor publish receipts — is
  // dispatchd-host state like the candidate gate: undefined off that host.
  const worktrees = readyMarket.state === 'healthy'
    ? await readReadyWorktrees(runsDir, readyMarket.text, routerQueueMd.text || null)
    : null;
  // dispatchd's repo-priority pause — queue/repo-shares.json's per-repo
  // `priority` verdict folded onto the ready rows whose repo_key() the owner
  // paused — is a runs-root read like the dead-supply inputs; undefined off
  // a verifiably readable ready pair or shares file.
  const repoPauses = readyMarket.state === 'healthy'
    ? await readReadyRepoPauses(runsDir, readyMarket.text, routerQueueMd.text || null)
    : null;
  // dispatchd's parent-active deferral — an undone -CR1 recovery child
  // waits every tick while its parent is still active — folds the same
  // jobs tail (ACTIVE_LAUNCHES), the queue/run listing (.reaping) and the
  // dispatchd host's wt/<parent> probe; the ps-derived legs stay
  // unmodelled, so the verdict is a lower bound on dispatchd's wait set.
  const recoveryWaits = readyMarket.state === 'healthy'
    ? await readReadyRecoveryWaits(runsDir, readyMarket.text, routerQueueMd.text || null,
        runEntries, activeAttempts)
    : null;
  // dispatchd's DONE-NOOP candidate gate — a ready row whose work already
  // landed (a merged_jobs receipt or a terminal_target source/target PR
  // fresh in admission_history's pr_states fold) is removed from the
  // candidate set before the market ranks it, so it is not feedable
  // capacity. Same jobs tail plus each surviving row's prompt cell;
  // undefined without a verifiably readable ledger pair, like the other
  // ledger gates.
  const terminalNoops = readyMarket.state === 'healthy' && jobsMarket.state === 'healthy'
    ? await readReadyTerminalNoops(readyMarket.text, routerQueueMd.text || null, jobsMarket.text, generatedAt.getTime())
    : null;
  // dispatchd's launch_hold gate — a ready row whose job still owes
  // launch-failure backoff defers every tick until retry_at, and a row
  // whose bounded launch budget is spent drops out of ready.tsv — folds
  // queue/launch-retries.json keyed by launch_retry_key(job, prompt), a
  // runs-root read plus each surviving row's own prompt cell like the
  // duplicate-request gate; undefined without a verifiably readable ready
  // pair, like the other per-row gates.
  const launchHolds = readyMarket.state === 'healthy'
    ? await readReadyLaunchHolds(runsDir, readyMarket.text, routerQueueMd.text || null,
        { now: generatedAt.getTime() })
    : null;
  // dispatchd's precheck park gate — a ready row whose job still sits
  // inside its queue/precheck-parked.json backoff defers every tick, but
  // only while the market re-chooses the lane the park key was minted
  // under (park_key embeds the normalized line's chosen lane). Like the
  // launch-hold gate it is a runs-root read plus each surviving parked
  // row's spec cell and prompt cell; undefined without a verifiably
  // readable ready pair.
  const parks = readyMarket.state === 'healthy'
    ? await readReadyParks(runsDir, readyMarket.text, routerQueueMd.text || null,
        { now: generatedAt.getTime() })
    : null;
  // dispatchd's recut admission gate — a phantom-column ready row whose
  // (pr, headSha) identity already merged is not feedable capacity, and
  // one whose key a different identity job still holds active defers
  // every tick; folds queue/recut-loop.jsonl plus the same jobs tail
  // (merged_jobs) and ACTIVE_LAUNCHES. The process-scan/batch-member
  // owner legs stay unmodelled, so the defer verdict is a lower bound on
  // dispatchd's; undefined without a verifiably readable ready pair.
  const recuts = readyMarket.state === 'healthy'
    ? await readReadyRecuts(runsDir, readyMarket.text, routerQueueMd.text || null,
        jobsMarket.state === 'healthy' ? jobsMarket.text : null, activeAttempts)
    : null;
  // dispatchd's fix_main/drain same-target in-flight deferrals rebuild both
  // target sets from `alive` each tick; the replay approximates it with the
  // queue/run .dispatched grace marks and .reaping exclusions plus the
  // runs-root .base records — both listings optional like the market
  // inputs — filtered by the same .rc/RESULT completion evidence; the
  // ps/lsof process legs stay unmodelled.
  const rootEntries = readyMarket.state === 'healthy'
    ? await readdir(runsDir).catch(() => null)
    : null;
  const targetWaits = readyMarket.state === 'healthy'
    ? await readReadyTargetInflight(runsDir, readyMarket.text, routerQueueMd.text || null,
        rootEntries, runEntries)
    : null;
  // dispatchd's post-choose in-flight deferral — a market-chosen row whose
  // OWN job still sits in alive/reaping/publishing defers every tick; folds
  // the same .reaping/.dispatched marks and .base records the sibling target
  // gate reads, minus jobs whose .publish receipt already carries a RESULT
  // line; the ps/lsof process legs stay unmodelled.
  const inflight = readyMarket.state === 'healthy'
    ? await readReadyInflight(runsDir, readyMarket.text, routerQueueMd.text || null,
        rootEntries, runEntries)
    : null;
  // The replay runs only on a verified-complete ready.tsv read: a degraded or
  // missing read would parse as zero supply and could silence real starvation.
  const market: FleetAutopilotMarket | null = readyMarket.state === 'healthy'
    ? {
        inputs: {
          slots: slotsMarket.text || null,
          models: modelsMarket.text || null,
          budget: budgetMarket.text || null,
          adaptive: adaptiveMarket.text || null,
          hold: holds.text || null,
          routerQueue: routerQueueMd.text || null,
          batchSessions: batchSessions.text || null,
          claudeRecoveries: claudeRecoveries.text || null,
          resourceLive: resourceLive.text || null,
          admission,
          retryBlocks,
          emptySkips,
          deadJobs: deadJobs ?? null,
          worktrees: worktrees ?? null,
          activeAttempts,
          duplicateRequests: duplicateRequests ?? null,
          repoPauses: repoPauses ?? null,
          recoveryWaits: recoveryWaits ?? null,
          terminalNoops: terminalNoops ?? null,
          precheckSkips,
          launchHolds: launchHolds ?? null,
          parks: parks ?? null,
          recuts: recuts ?? null,
          targetWaits: targetWaits ?? null,
          inflight: inflight ?? null,
          nowMs: generatedAt.getTime(),
          ...(status.localGates ?? {}),
        },
        rows: readyHints(readyMarket.text, routerQueueMd.text || null, promptTexts, admission, retryBlocks, emptySkips, deadJobs ?? null, worktrees ?? null, activeAttempts, duplicateRequests ?? null, repoPauses ?? null, recoveryWaits ?? null, terminalNoops ?? null, precheckSkips, launchHolds ?? null, parks ?? null, recuts ?? null, targetWaits ?? null, inflight ?? null).rows,
        ...(status.healthy !== undefined && status.healthy.size > 0 ? { healthy: status.healthy } : {}),
      }
    : null;
  return {
    generatedAt: generatedAt.toISOString(),
    sources: { status: status.source === 'healthy' && !fresh ? 'degraded' : status.source, queue: queue.source, slots: slots.source, rebase: rebase.source },
    admission: fresh ? status.report : null, queue: queue.view, slots: slots.view, market, rebase: rebase.repos,
    ...(fresh && status.quotaDeferredLanes?.size ? { quotaDeferredLanes: status.quotaDeferredLanes } : {}),
    ...(holds.state === 'healthy' ? { operatorHolds: new Set(holds.text.split(/\s+/u).filter(Boolean)) } : {}),
    ...(opts.localWorkers ? { localWorkers: localWorkers ?? null } : {}),
  };
}

// ---------------------------------------------------------------------------
// Planner — pure, no I/O, no clock.
// ---------------------------------------------------------------------------

export type AutopilotGapKind = 'uncovered-conflicts' | 'starved-lane' | 'stale-parked-deps' | 'missing-restock';
/** Leverage order between equal severities: finished work blocked, then idle capacity, stale parks, then supply. */
const GAP_KIND_ORDER: Record<AutopilotGapKind, number> = {
  'uncovered-conflicts': 0, 'starved-lane': 1, 'stale-parked-deps': 2, 'missing-restock': 3,
};
export type AutopilotNoopReason = 'fleet-healthy' | 'capacity-bound' | 'dispatch-stall' | 'admission-closed' | 'state-unreadable';
export type AutopilotEnqueueType = 'rebase' | 'restock' | 'unpark';

export interface AutopilotGap {
  kind: AutopilotGapKind;
  lane: string | null;
  severity: number;
  detail: string;
  /** Bounded, path-free evidence for the proposal reviewer. */
  evidence: Record<string, unknown>;
}

export type AutopilotAction =
  | { kind: 'enqueue'; type: AutopilotEnqueueType; count: number; lane: string | null; repos?: string[]; detail: string }
  | { kind: 'hold-lane'; lane: string; detail: string }
  | { kind: 'no-op'; reason: AutopilotNoopReason; detail: string };

export interface AutopilotLane {
  lane: string;
  running: number | null;
  target: number | null;
  /** queued as reported by status.json (may include parked rows). */
  queued: number | null;
  /** Launchable READY rows from ready.tsv; null when the queue read is not healthy. */
  ready: number | null;
  /**
   * Hinted ready rows the shared work market would not reject on this lane
   * (no rejection codes from `derivedRowCodes`); null when the market inputs
   * were not measured or the lane lacks running/target evidence. Counts only
   * rows whose resolved hint names this lane — lane-open supply stays shared.
   */
  launchable: number | null;
  parked: number | null;
  /** Dependency-parked rows still waiting on merges, when measured. */
  depWaiting: number | null;
  held: boolean;
  /** target - running when both are known and the lane is not held; null otherwise. */
  freeSlots: number | null;
  /** running / target when both are known and target > 0; null otherwise. */
  utilization: number | null;
  /** Admission reason from status.json, when the lane has a row there. */
  reason: string | null;
}

export interface AutopilotReport {
  schema: typeof FLEET_AUTOPILOT_SCHEMA;
  readOnly: true;
  /** ok when every measured source is healthy; degraded when some read is partial; unreadable when nothing local was usable. */
  status: 'ok' | 'degraded' | 'unreadable';
  generatedAt: string;
  sources: AutopilotSources;
  global: { cap: number | null; running: number | null; atCap: boolean | null; admitReason: string | null; closed: boolean | null; nonCapClosed: boolean | null };
  lanes: AutopilotLane[];
  /** Every measured gap, highest severity first. */
  gaps: AutopilotGap[];
  /** The single highest-leverage gap the action answers; null on a healthy or unreadable fleet. */
  topGap: AutopilotGap | null;
  action: AutopilotAction;
}

/** Lane ids are untrusted queue/status text: bound length and strip control characters. */
function cleanLane(value: string): string {
  return Array.from(value.slice(0, 64), (char) => {
    const code = char.codePointAt(0)!;
    return code < 32 || (code >= 127 && code <= 159) || code === 0x2028 || code === 0x2029 ? ' ' : char;
  }).join('').trim();
}

/** Lane utilization joined across admission (status.json), the ready queue, slots.json and — when measured — the shared work market. */
export function autopilotLanes(state: FleetAutopilotState): AutopilotLane[] {
  const queueOk = state.queue !== null && state.sources.queue === 'healthy';
  const readyByLane = new Map((state.queue?.byLane ?? []).map((row) => [row.lane, row]));
  const depWaiting = new Map<string, number>();
  for (const row of state.queue?.unmetDeps ?? []) {
    const lane = row.lane ?? '';
    depWaiting.set(lane, (depWaiting.get(lane) ?? 0) + 1);
  }
  const slotsByLane = new Map((state.slots?.lanes ?? []).map((row) => [row.lane, row]));
  // The market replay scores each lane's hinted rows once per lane view; a
  // null context (slots.json absent or unparseable) leaves launchable
  // unmeasured rather than guessing eligibility.
  const market = state.market ?? null;
  const marketCtx = market === null ? null : marketContext(market.inputs);
  const hintedRows = new Map<string, ReadyMarketRow[]>();
  if (marketCtx !== null && market !== null) {
    for (const row of market.rows) {
      if (row.hint === null) continue;
      const bucket = hintedRows.get(row.hint);
      if (bucket === undefined) hintedRows.set(row.hint, [row]);
      else bucket.push(row);
    }
  }
  const names = new Set<string>([
    ...(state.admission?.lanes ?? []).map((row) => row.lane),
    ...(state.slots?.lanes ?? []).map((row) => row.lane),
    ...(state.queue?.byLane ?? []).map((row) => row.lane),
  ]);
  return [...names].sort((a, b) => a.localeCompare(b)).map((raw): AutopilotLane => {
    const lane = cleanLane(raw) || raw;
    const admit = state.admission?.lanes.find((row) => row.lane === lane) ?? null;
    const queuedRow = queueOk ? readyByLane.get(raw) ?? null : null;
    const running = admit?.running ?? null;
    const slot = slotsByLane.get(raw) ?? slotsByLane.get(lane);
    // Config decreases tighten the projection immediately. Increases need
    // a dispatcher tick that confirms the higher launch ceiling.
    const configuredTarget = slot
      ? Math.min(slot.target, slot.ceiling ?? slot.target, slot.hardCap ?? slot.target)
      : null;
    const rawTarget = admit === null ? configuredTarget : laneLaunchTarget(admit.target, configuredTarget);
    // Free memory measures room for new workers. Running workers already
    // occupy memory, so include them when deriving a total lane target.
    const memoryTarget = lane === LOCAL_LANE && running !== null && state.localWorkers != null
      ? running + state.localWorkers : null;
    const target = clampLocalTarget(rawTarget, { workers: memoryTarget });
    // A configured hold can arrive before the next dispatcher tick. The
    // tick can also observe runtime holds absent from slots.json.
    const held = state.operatorHolds?.has(lane) === true || admit?.held === true ||
      slot?.held === true || (admit === null && slot?.heldReason != null);
    const free = held || running === null || target === null ? null : Math.max(0, target - running);
    let launchable: number | null = null;
    if (marketCtx !== null && market !== null && running !== null && target !== null) {
      const view = marketLaneView(lane, running, target, admit?.held === true, marketCtx,
        market.healthy?.get(raw) ?? market.healthy?.get(lane) ?? null);
      launchable = 0;
      for (const row of hintedRows.get(lane) ?? []) {
        const codes = derivedRowCodes(row, lane, view);
        // `deferred_after_selection` alone means the market passed the row —
        // it waits on deferral, batch or tick order, not on a rejection.
        if (codes.length === 1 && codes[0] === 'deferred_after_selection') launchable += 1;
      }
    }
    return {
      lane,
      running, target,
      queued: admit?.queued ?? null,
      ready: queuedRow?.ready ?? (queueOk ? 0 : null),
      launchable,
      parked: queuedRow?.parked ?? (queueOk ? 0 : null),
      depWaiting: depWaiting.get(raw) ?? depWaiting.get(lane) ?? (queueOk ? 0 : null),
      held, freeSlots: free,
      utilization: running !== null && target !== null && target > 0 ? running / target : null,
      reason: admit?.reason ?? null,
    };
  });
}

function starvedAction(lane: AutopilotLane, lanes: AutopilotLane[], global: FleetAdmissionReport['global']): AutopilotAction {
  if (global.non_cap_closed) {
    const admitReason = global.admit_reason;
    return { kind: 'no-op', reason: 'admission-closed', detail: `'${lane.lane}' has launchable work and free slots, but fleet admission is closed${admitReason ? ` (${admitReason})` : ''}; nothing launches until it reopens.` };
  }
  if (global.at_cap) {
    // Existing and proposed holds drain together. Their combined running
    // count must bring the fleet strictly below the cap.
    const slotsNeeded = global.running - global.cap + 1;
    const heldRunning = new Map(lanes.flatMap(row =>
      row.held && row.running !== null ? [[row.lane, row.running] as const] : []));
    const draining = [...heldRunning.values()].reduce((sum, running) => sum + running, 0);
    const remaining = slotsNeeded - draining;
    if (remaining <= 0) {
      return { kind: 'no-op', reason: 'capacity-bound',
        detail: `'${lane.lane}' is waiting at the fleet cap. Running jobs on held lanes can free a slot as they finish.` };
    }
    const holdable = lanes
      .filter((row) => row.lane !== lane.lane && !row.held && row.running !== null && row.running >= remaining &&
        (row.target ?? 0) > 0 && (row.ready ?? 0) > (row.target ?? 0) * AUTOPILOT_OVER_DEEP_FACTOR)
      .sort((a, b) => (b.ready ?? 0) / (b.target || 1) - (a.ready ?? 0) / (a.target || 1) || a.lane.localeCompare(b.lane));
    if (holdable.length > 0) {
      const target = holdable[0]!;
      const dependency = draining > 0 ? ' This also relies on jobs on already-held lanes finishing.' : '';
      return {
        kind: 'hold-lane', lane: target.lane,
        detail: `Hold '${target.lane}' (ready ${target.ready} > ${AUTOPILOT_OVER_DEEP_FACTOR}x target ${target.target}) so '${lane.lane}' queued work can reach the freed cap.${dependency}`,
      };
    }
    return { kind: 'no-op', reason: 'capacity-bound', detail: `'${lane.lane}' has queued work under target but the global cap is full; no eligible sibling can drain enough running jobs to free a slot.` };
  }
  return { kind: 'no-op', reason: 'dispatch-stall', detail: `'${lane.lane}' has launchable work and free slots under the cap but is not running to target — the dispatcher should be launching.` };
}

/** One planning cycle over an assembled state. Deterministic; never throws on partial input. */
export function planFleetAutopilot(state: FleetAutopilotState): AutopilotReport {
  const gaps: AutopilotGap[] = [];
  const lanes = autopilotLanes(state);
  const admission = state.admission;
  const atCap = admission?.global.at_cap ?? null;
  const nonCapClosed = admission?.global.non_cap_closed ?? null;

  // uncovered-conflicts: conflicting bridge PRs with no current rebase job.
  for (const repo of state.rebase ?? []) {
    if (repo.uncovered === null && repo.staleHeadOnly === null) continue;
    const due = (repo.uncovered ?? 0) + (repo.staleHeadOnly ?? 0);
    if (due <= 0) continue;
    gaps.push({
      kind: 'uncovered-conflicts', lane: null,
      severity: 90 + Math.min(due, 10),
      detail: `${repo.repo}: ${due} conflicting bridge PR${due === 1 ? '' : 's'} with no current rebase job (of ${repo.conflicting ?? due} conflicting).`,
      evidence: { repo: repo.repo, conflicting: repo.conflicting, uncovered: repo.uncovered, staleHeadOnly: repo.staleHeadOnly, source: repo.source },
    });
  }

  // starved-lane: launchable work queued while running under target (not held).
  // When the market replay measured the lane, `launchable` — hinted rows with
  // no market rejection — is the waiting count: a lane whose every hinted row
  // the market rejects (quota, capability, tier, cost class) is blocked, not
  // starved, and earns no gap. Unmeasured markets keep the ready count.
  for (const lane of lanes) {
    if (state.quotaDeferredLanes?.has(lane.lane)) continue;
    const waiting = lane.launchable ?? lane.ready;
    if (lane.held || lane.running === null || lane.target === null || lane.running >= lane.target
        || waiting === null || waiting <= 0) continue;
    gaps.push({
      kind: 'starved-lane', lane: lane.lane,
      severity: 80 + Math.min(waiting, 15) + (lane.running === 0 ? 5 : 0),
      detail: `'${lane.lane}' runs ${lane.running} of target ${lane.target} with ${waiting} launchable job${waiting === 1 ? '' : 's'} waiting${atCap ? ' while the fleet sits at the cap' : ' under the cap'}.`,
      evidence: { running: lane.running, target: lane.target, waiting, ready: lane.ready, launchable: lane.launchable, queued: lane.queued, atCap, nonCapClosed },
    });
  }

  // stale-parked-deps: PARKED-DEP rows whose gate ids all merged but were never unparked.
  const met = state.queue?.metDeps ?? [];
  if (met.length > 0) {
    const byLane = new Map<string, number>();
    for (const row of met) byLane.set(row.lane ?? '', (byLane.get(row.lane ?? '') ?? 0) + 1);
    const modal = [...byLane.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]!;
    gaps.push({
      kind: 'stale-parked-deps', lane: modal[0] || null,
      severity: 60 + Math.min(met.length, 10),
      detail: `${met.length} parked DEP row${met.length === 1 ? '' : 's'} (${met.slice(0, 3).map((row) => row.job).join(', ')}${met.length > 3 ? ', …' : ''}) ${met.length === 1 ? 'has' : 'have'} all gates merged but ${met.length === 1 ? 'was' : 'were'} never unparked.`,
      evidence: { count: met.length, jobs: met.slice(0, 10).map((row) => row.job), byLane: Object.fromEntries(byLane) },
    });
  }

  // The shared market requires an explicit hint for local executors.
  const openSupply = state.queue?.unhinted ?? 0;
  for (const lane of lanes) {
    if (state.quotaDeferredLanes?.has(lane.lane)) continue;
    if (lane.held || lane.freeSlots === null || lane.freeSlots <= 0 || lane.ready !== 0) continue;
    if (openSupply > 0 && !LOCAL_LANES.has(lane.lane)) continue;
    gaps.push({
      kind: 'missing-restock', lane: lane.lane,
      severity: 50 + Math.min(lane.freeSlots * 2, 20),
      detail: `'${lane.lane}' has ${lane.freeSlots} free slot${lane.freeSlots === 1 ? '' : 's'} and no launchable work queued.`,
      evidence: { freeSlots: lane.freeSlots, running: lane.running, target: lane.target, parked: lane.parked, depWaiting: lane.depWaiting },
    });
  }

  gaps.sort((a, b) => b.severity - a.severity || GAP_KIND_ORDER[a.kind] - GAP_KIND_ORDER[b.kind] || (a.lane ?? '').localeCompare(b.lane ?? ''));
  const topGap = gaps[0] ?? null;

  const localUsable = admission !== null || state.sources.queue === 'healthy' || state.sources.slots === 'healthy';
  let action: AutopilotAction;
  if (!localUsable) {
    action = { kind: 'no-op', reason: 'state-unreadable', detail: 'No local queue, slots or admission source was readable; nothing safe to propose.' };
  } else if (topGap === null) {
    action = { kind: 'no-op', reason: 'fleet-healthy', detail: state.sources.queue === 'healthy'
      ? admission === null
        ? 'No gap measured with the available evidence; current dispatcher capacity is unknown.'
        : state.quotaDeferredLanes?.size
          ? 'No gap measured among lanes outside the dispatcher quota deferrals.'
          : 'No gap measured: every lane is held, at target, or fed to its queue.'
      : 'No gap measured with the available evidence; ready queue supply is unknown.' };
  } else {
    switch (topGap.kind) {
      case 'uncovered-conflicts': {
        const due = Math.min((topGap.evidence.uncovered as number ?? 0) + (topGap.evidence.staleHeadOnly as number ?? 0), AUTOPILOT_MAX_PROPOSED);
        action = {
          kind: 'enqueue', type: 'rebase', count: due, lane: null, repos: [topGap.evidence.repo as string],
          detail: `Enqueue ${due} rebase job${due === 1 ? '' : 's'} for ${topGap.evidence.repo}: conflicting bridge PRs have no current rebase coverage.`,
        };
        break;
      }
      case 'starved-lane':
        action = admission === null
          ? { kind: 'no-op', reason: 'state-unreadable', detail: 'Fleet admission is unknown, so starvation cannot be diagnosed.' }
          : starvedAction(lanes.find((row) => row.lane === topGap.lane)!, lanes, admission.global);
        break;
      case 'stale-parked-deps':
        action = {
          kind: 'enqueue', type: 'unpark', count: met.length, lane: topGap.lane,
          detail: `Enqueue an unpark sweep: ${met.length} parked DEP row${met.length === 1 ? ' sits' : 's sit'} stale with every gate merged.`,
        };
        break;
      case 'missing-restock': {
        if (admission === null) {
          action = { kind: 'no-op', reason: 'state-unreadable', detail: 'Fleet admission is unknown, so restock capacity cannot be measured.' };
          break;
        }
        if (nonCapClosed) {
          action = { kind: 'no-op', reason: 'admission-closed', detail: 'Fleet admission is closed, so the empty lane queue does not need an immediate restock.' };
          break;
        }
        const { cap, running } = admission.global;
        if (atCap || running >= cap) {
          action = { kind: 'no-op', reason: 'capacity-bound', detail: 'The fleet cap is full, so the empty lane queue does not need an immediate restock.' };
          break;
        }
        const count = Math.min(topGap.evidence.freeSlots as number, cap - running);
        action = {
          kind: 'enqueue', type: 'restock', count, lane: topGap.lane,
          detail: `Enqueue ${count} restock job${count === 1 ? '' : 's'} for '${topGap.lane}': the ready queue is empty and both the lane and fleet have room.`,
        };
        break;
      }
    }
  }

  const degraded = !localUsable ? false
    : [state.sources.status, state.sources.queue, state.sources.slots].some((source) => source !== 'healthy')
      || ['degraded', 'partial'].includes(state.sources.rebase);
  return {
    schema: FLEET_AUTOPILOT_SCHEMA,
    readOnly: true,
    status: !localUsable ? 'unreadable' : degraded ? 'degraded' : 'ok',
    generatedAt: state.generatedAt,
    sources: state.sources,
    global: {
      cap: admission?.global.cap ?? null,
      running: admission?.global.running ?? null,
      atCap: admission?.global.at_cap ?? null,
      admitReason: admission?.global.admit_reason ?? null,
      closed: admission?.global.closed ?? null,
      nonCapClosed: admission?.global.non_cap_closed ?? null,
    },
    lanes,
    gaps,
    topGap,
    action,
  };
}
