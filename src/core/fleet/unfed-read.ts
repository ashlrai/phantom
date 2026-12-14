/**
 * The shared unfed-capacity read: assembles the `fleet.unfed.v1` report
 * from the dispatcher's published files under the runs root — the one read
 * path `phm fleet unfed` and the fleet MCP `fleet_unfed` tool both serve,
 * so the CLI and MCP can never disagree about what a lane's utilization or
 * unfed verdict means. Read-only: any host capacity lookup is the same
 * bounded local query used by the resource planner. A missing optional input
 * degrades to "reasons unknown", never to a wrong answer; an absent or
 * unreadable queue/status.json throws, and the caller decides how to
 * report the failure.
 */
import { readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { desktopUpdateInterlockPresent } from '../desktop/update-interlock.js';
import { readTail, runsRoot } from '../metrics/loop-collect.js';
import { readFleetResourcePlan } from '../usage/resource-live/fleet-plan.js';
import { readRunsDiskGate } from './disk-gate.js';
import { diskGuardedJobIds } from './lane-starve.js';
import { LOCAL_LANES, marketHintIsOpen } from './unfed-market.js';
import { readPromptTexts } from './prompt-texts.js';
import { readReadyAdmission } from './ready-admission.js';
import { emptyGateSkips, precheckGateSkips, readReadyRetryBlocks } from './empty-retry.js';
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
import {
  currentUnfed, foldClaimOverrides, foldDecisionOutcomes, foldMarketOverrides,
  foldReroutes, foldRouteRejections, foldUnfedHistory, readyHints, type UnfedReport,
} from './unfed-capacity.js';

const UNFED_DEFAULT_WINDOW_HOURS = 24;
export const UNFED_MAX_WINDOW_HOURS = 24 * 7;

const MAX_FILE_BYTES = 8 * 1024 * 1024;
/** router-queue.md is append-mostly Markdown history; give it a wider bound. */
const ROUTER_QUEUE_MAX_BYTES = 32 * 1024 * 1024;
/** The market log is mostly route decisions; the tail bounds the read. */
const HISTORY_TAIL_BYTES = 32 * 1024 * 1024;
/** The jobs ledger carries every lifecycle event; claims fold from its tail. */
const CLAIMS_TAIL_BYTES = 32 * 1024 * 1024;

async function readBounded(path: string, maxBytes = MAX_FILE_BYTES): Promise<string | null> {
  try {
    const info = await stat(path);
    if (!info.isFile() || info.size > maxBytes) throw new Error('unreadable or over read bound');
    return await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

/** Optional market inputs: any read failure degrades to "reasons unknown", never to a wrong answer. */
async function readOptional(path: string, maxBytes = MAX_FILE_BYTES): Promise<string | null> {
  try {
    return await readBounded(path, maxBytes);
  } catch {
    return null;
  }
}

/** Optional directory listing: an unlistable dir degrades to null, never to a wrong answer. */
async function listOptional(dir: string): Promise<string[] | null> {
  try {
    return await readdir(dir);
  } catch {
    return null;
  }
}

interface UnfedReadOptions {
  /** Runs root holding queue/ and metrics/. Default: ASHLR_RUNS_DIR, then ~/.ashlr-runs (as the CLI resolves it). */
  runsDir?: string;
  /** Fold window in hours for the history/override/claims/outcome/rejection/reroute sections. Default 24. */
  windowHours?: number;
  /** Evaluation clock; defaults to Date.now. */
  now?: () => number;
  readCapacity?: typeof readFleetResourcePlan;
  /**
   * Home whose `~/.ashlr/DESKTOP_UPDATE_STOP` the report probes. Default is
   * the process home dispatchd reads. Callers that pass a private directory
   * keep that probe off the shared home.
   */
  interlockHome?: string;
}

/**
 * One unfed report through the shared `fleet.unfed.v1` projection. Throws a
 * coded error when queue/status.json cannot serve the read — `unfed-status-missing`
 * when no dispatcher has published it, `unfed-status-unreadable` when it exists
 * but cannot be read, `unfed-status-invalid` when it is not a dispatchd status
 * document — and when a required input exceeds its read bound. Every other
 * input is optional: an unavailable ready.tsv leaves queue-derived counts
 * unknown, a missing market file leaves the matching fold `available: false`,
 * and a tail-truncated jobs ledger marks its claim/outcome counts a lower bound.
 */
export async function readUnfedReport(options: UnfedReadOptions = {}): Promise<UnfedReport> {
  const root = options.runsDir ?? runsRoot();
  const statusPath = join(root, 'queue', 'status.json');
  let status: string | null;
  try {
    status = await readBounded(statusPath);
  } catch {
    throw new Error('unfed-status-unreadable');
  }
  if (status === null) throw new Error('unfed-status-missing');
  // currentUnfed re-parses this document; parse it once here so a malformed
  // status.json is a status problem, not a raw SyntaxError surfacing from
  // inside the fold (a SyntaxError could also come from a market input).
  let statusData: unknown;
  try {
    statusData = JSON.parse(status);
  } catch {
    throw new Error('unfed-status-invalid');
  }
  const ready = await readOptional(join(root, 'queue', 'ready.tsv'));
  const [slots, models, budget, adaptive, hold, routerQueue, batchSessions, claudeRecoveries, resourceLive, runEntries, rootEntries] = await Promise.all([
    readOptional(join(root, 'queue', 'slots.json')),
    readOptional(join(root, 'models.json')),
    readOptional(join(root, 'queue', 'budget-overrides.json')),
    readOptional(join(root, 'queue', 'adaptive.json')),
    readOptional(join(root, 'HOLD')),
    readOptional(join(root, 'queue', 'router-queue.md'), ROUTER_QUEUE_MAX_BYTES),
    // The dispatcher's per-job gates read the same files: batch-sessions.json
    // scopes Devin, claude-recoveries.json excludes recovery children from
    // claude/metered lanes, and resource-live.json decides whether an API
    // lane's advertised 'included' cost class survives the promo rewrite.
    readOptional(join(root, 'bin', 'batch-sessions.json')),
    readOptional(join(root, 'queue', 'claude-recoveries.json')),
    readOptional(join(root, 'state', 'resource-live.json')),
    // The .diskguard marks are optional evidence like the market inputs: an
    // unlistable queue/run degrades diskGuardedRows and the disk_guarded
    // blocked codes to null/absent, never to a guessed zero.
    listOptional(join(root, 'queue', 'run')),
    // The runs-root listing carries the .base worktree records the
    // fix_main/drain in-flight gate reads; unlistable degrades that gate's
    // .base leg the same way.
    listOptional(root),
  ]);
  const nowMs = (options.now ?? Date.now)();
  const unfedCapacity = typeof statusData === 'object' && statusData !== null
    ? (statusData as Record<string, unknown>).unfed_capacity : null;
  const publishedUnfed = typeof unfedCapacity === 'object' && unfedCapacity !== null
    && !Array.isArray(unfedCapacity);
  // A published unfed_capacity verdict is the dispatcher's own and never
  // replays per-row sizes or candidate probes; only the derived view pays
  // for them. The record test mirrors currentUnfed's isRecord check exactly.
  const [promptTexts, admission] = publishedUnfed
    ? [undefined, undefined] as const
    : await Promise.all([
        readPromptTexts(root, ready, routerQueue),
        // dispatchd's candidate gate rejects rows whose repo clone or prompt
        // file is missing before the market sees them; the replay needs the
        // same verdicts or dead rows read as live supply.
        readReadyAdmission(root, ready, routerQueue),
      ]);
  const [marketRead, jobsRead, capacity, diskGate] = await Promise.all([
    readTail(join(root, 'metrics', 'work-market.jsonl'), HISTORY_TAIL_BYTES),
    readTail(join(root, 'metrics', 'jobs.jsonl'), CLAIMS_TAIL_BYTES),
    (options.readCapacity ?? readFleetResourcePlan)(root, nowMs).catch(() => null),
    // The disk-gate reading is optional evidence like the market inputs: an
    // unmeasurable volume reports reuseOnly null and keeps `.diskguard` marks
    // as evidence rather than guessing the gate state.
    readRunsDiskGate(root),
  ]);
  const history = marketRead?.text ?? null;
  const jobsText = jobsRead?.text ?? null;
  const window = options.windowHours ?? UNFED_DEFAULT_WINDOW_HOURS;
  const jobsTruncated = jobsRead?.truncated ?? false;
  // dispatchd's per-job empty-retry lane blocks: the same jobs-ledger tail
  // the claims fold uses, each row's own prompt cell, one local
  // origin/HEAD probe per repo and the recent empty attempts' log tails.
  // Like the candidate gate it is evaluated only on the derived view — a
  // published unfed_capacity verdict is dispatchd's own and never replays —
  // and only on the dispatchd host (~/Projects/ashlrai present).
  const retryBlocks = publishedUnfed
    ? undefined
    : await readReadyRetryBlocks(root, ready, routerQueue, jobsText, { now: nowMs });
  // dispatchd's job-level empty gate is a pure ledger fold over the same
  // jobs tail — no probes — so it costs nothing extra on the derived view
  // and stays unmodelled when the ledger could not be read.
  const emptySkips = publishedUnfed || jobsText === null ? undefined : emptyGateSkips(jobsText);
  // dispatchd's coded precheck/dupcheck DONE-NOOP declines are a pure fold
  // over the same jobs tail — the coded skipped_empty/precheck_skip rows
  // the empty-gate fold deliberately excludes — so they cost nothing
  // extra on the derived view and stay unmodelled when the ledger could
  // not be read.
  const precheckSkips = publishedUnfed || jobsText === null ? undefined : precheckGateSkips(jobsText);
  // dispatchd's ACTIVE_LAUNCHES membership is a pure ledger fold over the
  // same jobs tail — no probes — so it costs nothing extra on the derived
  // view and stays unmodelled when the ledger could not be read.
  const activeAttempts = publishedUnfed || jobsText === null ? undefined : activeLaunchJobs(jobsText);
  // dispatchd's duplicate-request deferral — a ready row whose request_hash
  // an ACTIVE_LAUNCHES claim already owns defers every tick — folds the same
  // jobs tail plus each surviving row's own prompt cell (rd(f[4]) semantics).
  // Like the other ledger gates it stays unmodelled without a readable
  // ledger, and like the dead-supply reads it evaluates on any host: a
  // prompt cell that does not resolve contributes no verdict for its row.
  const duplicateRequests = publishedUnfed
    ? undefined
    : await readReadyDuplicateRequests(ready, routerQueue, jobsText);
  // dispatchd's pre-market dead-supply drops — queue/RETIRED plus
  // router-queue.md RETIRED lines, per-job .publish RESULT receipts and
  // queue/run .batched leases — are runs-root reads like the market inputs
  // themselves, so they evaluate on any host with a runs directory. Like
  // the candidate gate they matter only on the derived view: a published
  // unfed_capacity verdict is dispatchd's own and never replays.
  const deadJobs = publishedUnfed
    ? undefined
    : await readReadyDeadJobs(root, ready, routerQueue, runEntries);
  // dispatchd's finished-worktree deferral — ~/Projects/ashlrai/wt/<job>
  // marks exempted by queue/keep.txt and supervisor publish receipts — is
  // dispatchd-host state like the candidate gate, so it evaluates only on
  // the derived view and only where the checkout root exists.
  const worktrees = publishedUnfed
    ? undefined
    : await readReadyWorktrees(root, ready, routerQueue);
  // dispatchd's repo-priority pause — queue/repo-shares.json's per-repo
  // `priority` verdict folded onto the ready rows whose repo_key() the owner
  // paused — is a runs-root read like the dead-supply inputs, so it
  // evaluates on any host with a runs directory. Like the other per-row
  // gates it matters only on the derived view: a published unfed_capacity
  // verdict is dispatchd's own and never replays.
  const repoPauses = publishedUnfed
    ? undefined
    : await readReadyRepoPauses(root, ready, routerQueue);
  // dispatchd's parent-active deferral — an undone -CR1 recovery child
  // waits every tick while its parent is still active — folds the same
  // jobs tail (ACTIVE_LAUNCHES), the queue/run listing (.reaping) and the
  // dispatchd host's wt/<parent> probe; the ps-derived legs stay
  // unmodelled, so the verdict is a lower bound on dispatchd's wait set.
  // Like the other per-row gates it matters only on the derived view.
  const recoveryWaits = publishedUnfed
    ? undefined
    : await readReadyRecoveryWaits(root, ready, routerQueue, runEntries, activeAttempts);
  // dispatchd's DONE-NOOP candidate gate — a ready row whose work already
  // landed (a merged_jobs receipt, or a terminal_target source/target PR
  // still fresh in admission_history's pr_states fold) is removed from the
  // candidate set before the market ranks it. Like the other ledger gates
  // it folds the same jobs tail plus each surviving row's own prompt cell,
  // and like them it matters only on the derived view: a published
  // unfed_capacity verdict is dispatchd's own and never replays.
  const terminalNoops = publishedUnfed
    ? undefined
    : await readReadyTerminalNoops(ready, routerQueue, jobsText, nowMs);
  // dispatchd's launch_hold gate — a ready row whose job still owes
  // launch-failure backoff defers every tick until retry_at, and a row
  // whose bounded launch budget is spent drops out of ready.tsv — folds
  // queue/launch-retries.json keyed by launch_retry_key(job, prompt), a
  // runs-root read plus each surviving row's own prompt cell like the
  // duplicate-request gate. Like the other per-row gates it matters only
  // on the derived view: a published unfed_capacity verdict is dispatchd's
  // own and never replays.
  const launchHolds = publishedUnfed
    ? undefined
    : await readReadyLaunchHolds(root, ready, routerQueue, { now: nowMs });
  // dispatchd's precheck park gate — a ready row whose job still sits
  // inside its queue/precheck-parked.json backoff defers every tick, but
  // only while the market re-chooses the lane the park key was minted
  // under (park_key embeds the normalized line's chosen lane). The reader
  // folds the state file plus each surviving row's spec cell and prompt
  // cell like the sibling gates; like them it matters only on the derived
  // view: a published unfed_capacity verdict is dispatchd's own and never
  // replays.
  const parks = publishedUnfed
    ? undefined
    : await readReadyParks(root, ready, routerQueue, { now: nowMs });
  // dispatchd's recut admission gate — a phantom-column ready row whose
  // (pr, headSha) identity already merged drops out before the market
  // (`recut_already_merged`), and one whose key a different identity job
  // still holds active defers every tick (`recut_in_flight`). The reader
  // folds queue/recut-loop.jsonl plus the same jobs tail (merged_jobs) and
  // ACTIVE_LAUNCHES; the process-scan/batch-member owner legs stay
  // unmodelled, so the defer verdict is a lower bound on dispatchd's.
  // Like the other per-row gates it matters only on the derived view: a
  // published unfed_capacity verdict is dispatchd's own and never replays.
  const recuts = publishedUnfed
    ? undefined
    : await readReadyRecuts(root, ready, routerQueue, jobsText, activeAttempts);
  // dispatchd's fix_main/drain same-target in-flight deferrals — a ready
  // RQ-FIX-MAIN row waits while another fix-main job for its repo still
  // runs, and an RQ-DRAIN row while a drain job for its (repo, PR) does —
  // rebuild both target sets from dispatchd's `alive` each tick. The replay
  // approximates `alive` with the queue/run .dispatched grace marks and
  // .reaping exclusions plus the runs-root .base records, filtered by the
  // same .rc/RESULT completion evidence; the ps/lsof process legs stay
  // unmodelled. Like the other per-row gates it matters only on the
  // derived view: a published unfed_capacity verdict is dispatchd's own
  // and never replays.
  const targetWaits = publishedUnfed
    ? undefined
    : await readReadyTargetInflight(root, ready, routerQueue, rootEntries, runEntries);
  // dispatchd's post-choose in-flight deferral — a market-chosen row whose
  // OWN job still sits in alive/reaping/publishing defers every tick —
  // folds the same runs-root .base records and queue/run .dispatched/.reaping
  // marks the sibling target gate reads, minus jobs whose .publish receipt
  // already carries a RESULT line; the ps/lsof process legs and the
  // worktree-account freshness conditions stay unmodelled, so the verdict
  // is the same bounded approximation the sibling carries. Like the other
  // per-row gates it matters only on the derived view: a published
  // unfed_capacity verdict is dispatchd's own and never replays.
  const inflight = publishedUnfed
    ? undefined
    : await readReadyInflight(root, ready, routerQueue, rootEntries, runEntries);
  let current: ReturnType<typeof currentUnfed>;
  try {
    current = currentUnfed(status, ready, {
      slots, models, budget, adaptive, hold, routerQueue,
      batchSessions, claudeRecoveries, resourceLive, promptTexts, admission, retryBlocks, emptySkips, deadJobs, worktrees, activeAttempts, duplicateRequests, repoPauses, recoveryWaits, terminalNoops, precheckSkips, launchHolds, parks, recuts, targetWaits, inflight, nowMs,
      // Probed at report time, like the disk gate. Consulted only to name
      // an admission_stopped verdict that arrived with no recorded reason,
      // so a held-then-released interlock cannot relabel a stop the tick
      // already explained.
      desktopInterlock: desktopUpdateInterlockPresent(options.interlockHome),
    },
      runEntries === null ? null : diskGuardedJobIds(runEntries), diskGate);
  } catch (error) {
    // Only status.json shape errors carry currentUnfed's 'invalid status'/
    // 'invalid lane' markers; a malformed market input (slots.json,
    // models.json, ...) keeps its own error rather than being misreported
    // as a status problem.
    const message = error instanceof Error ? error.message : '';
    if (message === 'invalid status' || message === 'invalid lane') throw new Error('unfed-status-invalid');
    throw error;
  }
  const advisory = capacity && ready !== null && current.statusFresh ? readyHints(ready, routerQueue, promptTexts, admission, retryBlocks, emptySkips, deadJobs, worktrees, activeAttempts, duplicateRequests, repoPauses, recoveryWaits, terminalNoops, precheckSkips, launchHolds, parks, recuts, targetWaits, inflight) : null;
  // Lane-open rows are potential supply for every lane that accepts them.
  // A hint naming no lane the dispatcher runs is open-equivalent supply —
  // the market routes it under an unknown_preference override with open
  // work's eligibility — so it joins the open count rather than hiding in
  // a byLane bucket no resource lane reads. Local-execution hints stay
  // out: with their lane absent they are dead supply everywhere.
  const unfedLanes = new Set(current.resources.map(r => r.lane));
  let readyOpen = advisory?.byLane.get('') ?? 0;
  if (advisory !== null) {
    for (const [hint, n] of advisory.byLane) {
      if (hint !== '' && marketHintIsOpen(hint, unfedLanes)) readyOpen += n;
    }
  }
  return {
    ...current,
    resourcePlan: capacity?.lanes.map(({ lane, running, target_concurrency, additional_slots }) => {
      // Lane-open rows are potential supply only for lanes that accept them:
      // local executors require an explicit hint (the same LOCAL_LANES rule
      // the starvation headline, supply, waste and launchable reads apply),
      // so crediting open rows here would report a local lane's genuinely
      // unfilled plan slots as covered.
      const openSupply = LOCAL_LANES.has(lane) ? 0 : readyOpen;
      const potentialSupply = (advisory?.byLane.get(lane) ?? 0) + openSupply;
      return { lane, running, target: target_concurrency,
        unfedSlots: advisory === null || additional_slots === null ? null
          : Math.min(Math.max(0, additional_slots - potentialSupply), advisory.waiting - potentialSupply) };
    }) ?? null,
    marketTruncated: marketRead?.truncated ?? false,
    history: foldUnfedHistory(history, nowMs, window),
    overrides: foldMarketOverrides(history, nowMs, window),
    claims: foldClaimOverrides(jobsText, nowMs, window, jobsTruncated),
    decisionOutcomes: foldDecisionOutcomes(history, jobsText, nowMs, window, jobsTruncated),
    rejections: foldRouteRejections(history, nowMs, window),
    reroutes: foldReroutes(history, nowMs, window),
  };
}
