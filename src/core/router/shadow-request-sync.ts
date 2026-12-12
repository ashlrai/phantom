/**
 * shadow-request-sync.ts — evaluate recorded dispatch route requests against
 * the shadow policy, on the self-improvement cadence.
 *
 * `phm route decide` (src/cli/route.ts) appends one route.shadow-request.v1
 * row per call to <runsDir>/metrics/route.shadow-requests.jsonl — the verb
 * dispatchd's per-tick observe_typed_route samples on the first ready queue
 * row, so the journal is the production request stream. Until this sync the
 * journal had no reader: route.shadow.jsonl's only writer stayed the manual
 * `phm route shadow eval --record` verb, so the lane-shadow channel
 * route-shadow-starvation-backlog watches never accumulated evidence.
 *
 * Each run folds the request rows past a byte-offset watermark
 * (metrics/route.shadow-eval.json) through evaluateShadowPolicy and appends
 * the resulting route.shadow.v1 records via recordShadowPolicyDecision —
 * the same advisory, dispatched:false rows the manual verb writes, now on
 * real traffic. The recorded live pick is passed as liveDecision, so
 * live_lane is what production actually chose; candidate enumeration and
 * outcome ranking run on evaluation-time sources, outcomes and quality
 * receipts — the comparison the policy exists to measure.
 *
 * Every registered policy the run's evidence supports evaluates each
 * request: class-failure-avoidance, tokens-per-merge, ci-first-pass,
 * wall-time-per-merge, review-acceptance, merge-latency,
 * empty-finish-rate, merge-queue-friction, review-load,
 * launch-failure-rate, provider-wall-rate, empty-error-rate,
 * pool-throttle-rate, queue-wait, nonzero-exit-rate, revert-rate,
 * publish-yield, empty-starvation-rate, pool-pct-per-merge,
 * publish-wait, diff-size, session-handoff-rate,
 * launch-give-up-rate, break-master-rate, ci-wall,
 * batch-retry-rate, noop-rate, cost-per-merge,
 * cache-write-share, recovery-respawn-rate, launch-footprint,
 * cpu-footprint, memory-headroom, passk, node-failure-rate and
 * session-pool-lease-rate always — all
 * thirty-six rank on the outcome fold the run already reads — and
 * tune-weights whenever the router.weights.v1 journal
 * (metrics/router-weights.jsonl, read through readTuneWeightTable)
 * retains at least one class-scoped
 * proposal — the first consumer that journal ever had. Each policy's
 * record is
 * independent evidence: a failed evaluation or append is counted and
 * skipped like any poison row, while the per-run cap admits a request
 * row only when every policy's record fits — the watermark never
 * passes a row the cap deferred half-evaluated.
 *
 * Honesty rules, same as every other sync:
 *  - Read-only on every input journal; the only writes are the shadow
 *    ledger appends and the watermark state file, both under the runs dir.
 *  - A request row counts only under the exact producer contract —
 *    parseShadowRouteRequestRow re-validates the whole RouteRequest through
 *    routeRequestSchema; malformed lines are skipped and counted, never
 *    guessed or partially trusted.
 *  - The watermark advances only past rows this run finished with: a valid
 *    row counts 'evaluated' after its record append returns, 'failed' rows
 *    are counted and skipped (a poison record cannot stall the journal),
 *    and the offset never passes a row still awaiting evaluation. When the
 *    sources/outcomes/quality reads cannot produce evidence the run
 *    defers — offset stays, rows wait for the next cadence.
 *  - Evaluation is capped per run (MAX_SHADOW_EVALS_PER_RUN) so a backlog
 *    drains over successive ticks instead of one unbounded pass; the
 *    signal aborts between rows.
 *  - Nothing here routes, dispatches or mutates live state — records are
 *    advisory evidence for the shadow report and backlog feeds.
 */
import { constants } from 'node:fs';
import { lstat, mkdir, open, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { writePrivateFileAtomic } from '../verse/preferences.js';
import { withRunwayYield } from '../queue/route-yield.js';
import { loadRouteSources, type RouteSources } from '../routing/decision-candidates.js';
import { readControllerQuality, type ControllerQualityReceipt } from './controller-quality.js';
import {
  readRouterOutcomes, resolveRouterRunsDir, type RouterOutcome,
} from './outcomes.js';
import {
  BATCH_RETRY_RATE_SHADOW_POLICY, BREAK_MASTER_RATE_SHADOW_POLICY, CACHE_WRITE_SHARE_SHADOW_POLICY, CI_FIRST_PASS_SHADOW_POLICY, CI_WALL_SHADOW_POLICY, COST_PER_MERGE_SHADOW_POLICY, CPU_FOOTPRINT_SHADOW_POLICY, DEFAULT_SHADOW_POLICY, DIFF_SIZE_SHADOW_POLICY, EMPTY_ERROR_RATE_SHADOW_POLICY, EMPTY_FINISH_RATE_SHADOW_POLICY, EMPTY_STARVATION_RATE_SHADOW_POLICY, evaluateShadowPolicy, LAUNCH_FAILURE_RATE_SHADOW_POLICY, LAUNCH_FOOTPRINT_SHADOW_POLICY, LAUNCH_GIVE_UP_RATE_SHADOW_POLICY, MEMORY_HEADROOM_SHADOW_POLICY, MERGE_LATENCY_SHADOW_POLICY, MERGE_QUEUE_FRICTION_SHADOW_POLICY, NONZERO_EXIT_RATE_SHADOW_POLICY, NOOP_RATE_SHADOW_POLICY, NODE_FAILURE_RATE_SHADOW_POLICY, parseShadowRouteRequestRow, PASSK_SHADOW_POLICY, POOL_PCT_PER_MERGE_SHADOW_POLICY, POOL_THROTTLE_RATE_SHADOW_POLICY, PROVIDER_WALL_RATE_SHADOW_POLICY, PUBLISH_WAIT_SHADOW_POLICY, PUBLISH_YIELD_SHADOW_POLICY, QUEUE_WAIT_SHADOW_POLICY, recordShadowPolicyDecision, RECOVERY_RESPAWN_RATE_SHADOW_POLICY,
  REVERT_RATE_SHADOW_POLICY,
  REVIEW_ACCEPTANCE_SHADOW_POLICY, REVIEW_LOAD_SHADOW_POLICY, SESSION_HANDOFF_RATE_SHADOW_POLICY, SESSION_POOL_LEASE_RATE_SHADOW_POLICY, SHADOW_REQUESTS_LEDGER_RELATIVE, TUNE_WEIGHTS_SHADOW_POLICY, TOKENS_PER_MERGE_SHADOW_POLICY,
  WALL_TIME_PER_MERGE_SHADOW_POLICY,
  type ShadowPolicyName, type ShadowPolicyRecord, type ShadowRouteRequestRow,
} from './shadow-policy.js';
import { readTuneWeightTable, type TuneWeightTableRead } from './tune-weight-ledger.js';

export const SHADOW_EVAL_STATE_RELATIVE = join('metrics', 'route.shadow-eval.json');
export const SHADOW_EVAL_STATE_SCHEMA = 'route.shadow-eval-state.v1' as const;
/** Newest journal bytes one run may scan; larger backlogs drain over successive runs. */
const MAX_REQUEST_BYTES_PER_RUN = 4 * 1024 * 1024;
/** Evaluations one run may append; bounds the per-tick cost of a deep backlog. */
export const MAX_SHADOW_EVALS_PER_RUN = 100;

export interface ShadowEvalSyncDeps {
  /** Route sources for candidate enumeration; default loadRouteSources + withRunwayYield. */
  sources?: (runsDir: string) => Promise<RouteSources>;
  /** Outcome rows the policy ranks on; default readRouterOutcomes(...).outcomes. */
  outcomes?: (runsDir: string) => Promise<readonly RouterOutcome[]>;
  /** Controller quality receipts; default readControllerQuality(...).receipts. */
  quality?: (runsDir: string) => Promise<readonly ControllerQualityReceipt[]>;
  /**
   * router.weights.v1 proposal table for the tune-weights policy; default
   * readTuneWeightTable. A failed or empty read leaves the
   * class-failure-avoidance evaluation untouched — tune-weights simply
   * records nothing that run.
   */
  weights?: (runsDir: string) => Promise<TuneWeightTableRead>;
  /** Policy evaluation; default evaluateShadowPolicy. */
  evaluate?: typeof evaluateShadowPolicy;
  /** Shadow-ledger append; default recordShadowPolicyDecision. */
  record?: typeof recordShadowPolicyDecision;
}

export interface ShadowEvalSyncResult {
  state: 'read' | 'missing' | 'unreadable' | 'not-file' | 'deferred';
  /** Request rows seen inside the scanned window (valid + invalid). */
  requests_seen: number;
  invalid_rows: number;
  evaluated: number;
  /** Valid rows whose evaluation or record append threw; skipped, never retried. */
  failed: number;
  /** Valid rows left beyond the per-run cap, an evidence-read failure, or abort. */
  deferred_rows: number;
  /** Watermark after this run — past every row finished with. */
  offset: number;
}

interface JournalRange {
  state: 'read' | 'missing' | 'unreadable' | 'not-file';
  /** Complete lines only (through the last newline), as utf8 text. */
  text: string;
  /** Absolute file offset just past the last complete line returned. */
  end: number;
}

/**
 * Bounded read of one regular file from a byte offset, same symlink and
 * file-type refusals as outcomes.ts's openLedger. Only complete lines are
 * returned: `end` stops at the last newline so a torn tail waits for the
 * next run instead of being parsed half-written.
 */
async function readJournalRange(path: string, offset: number, maxBytes: number): Promise<JournalRange> {
  const empty = (state: JournalRange['state'], end = offset): JournalRange => ({ state, text: '', end });
  const noFollow = constants.O_NOFOLLOW || 0;
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    const flags = constants.O_RDONLY | noFollow | constants.O_NONBLOCK;
    if (noFollow) {
      handle = await open(path, flags);
    } else {
      // Windows does not expose O_NOFOLLOW; verify name and descriptor like openLedger.
      const before = await lstat(path, { bigint: true });
      if (before.isSymbolicLink()) return empty('unreadable');
      if (!before.isFile()) return empty('not-file');
      handle = await open(path, flags);
      const opened = await handle.stat({ bigint: true });
      const named = await lstat(path, { bigint: true });
      const verified = opened.isFile() && named.isFile()
        && opened.dev === before.dev && opened.ino === before.ino
        && named.dev === opened.dev && named.ino === opened.ino;
      if (!verified) { await handle.close(); handle = null; return empty('unreadable'); }
    }
    const stat = await handle.stat();
    if (!stat.isFile()) return empty('not-file');
    // The journal is append-only; a smaller file means it was replaced, so
    // the watermark rewinds to zero rather than stranding past the new rows.
    const start = stat.size < offset ? 0 : Math.min(Math.max(0, Math.trunc(offset)), stat.size);
    const length = Math.min(stat.size - start, maxBytes);
    if (length <= 0) return { state: 'read', text: '', end: start };
    const bytes = Buffer.alloc(length);
    const { bytesRead } = await handle.read(bytes, 0, length, start);
    if (bytesRead !== length) return empty('unreadable');
    const lastNewline = bytes.lastIndexOf(0x0a);
    if (lastNewline < 0) return { state: 'read', text: '', end: start };
    const complete = bytes.subarray(0, lastNewline + 1);
    return { state: 'read', text: complete.toString('utf8'), end: start + complete.length };
  } catch (error) {
    return empty((error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unreadable');
  } finally {
    if (handle) await handle.close().catch(() => {});
  }
}

async function readSyncState(path: string): Promise<number | null> {
  try {
    const raw: unknown = JSON.parse(await readFile(path, 'utf8'));
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const rec = raw as Record<string, unknown>;
    return rec['schema'] === SHADOW_EVAL_STATE_SCHEMA && Number.isSafeInteger(rec['offset']) && (rec['offset'] as number) >= 0
      ? rec['offset'] as number : null;
  } catch {
    return null;
  }
}

async function writeSyncState(runsDir: string, offset: number): Promise<void> {
  const path = join(runsDir, SHADOW_EVAL_STATE_RELATIVE);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  writePrivateFileAtomic(path, `${JSON.stringify({ schema: SHADOW_EVAL_STATE_SCHEMA, offset })}\n`);
}

const defaultSources = async (runsDir: string): Promise<RouteSources> =>
  withRunwayYield(runsDir, await loadRouteSources(runsDir));
const defaultOutcomes = async (runsDir: string): Promise<readonly RouterOutcome[]> =>
  (await readRouterOutcomes({ runsDir })).outcomes;
const defaultQuality = async (runsDir: string): Promise<readonly ControllerQualityReceipt[]> =>
  (await readControllerQuality({ runsDir })).receipts;
const defaultWeights = async (runsDir: string): Promise<TuneWeightTableRead> =>
  readTuneWeightTable(runsDir);

/**
 * Fold unevaluated request rows into route.shadow.v1 records. Per-row
 * failures are counted and skipped, evidence-read failures defer the whole
 * valid backlog, and the watermark only advances past finished rows.
 * Journal content never throws — only programmer errors propagate.
 */
export async function syncRouteShadowEvaluations(opts: {
  runsDir?: string;
  signal?: AbortSignal;
  maxEvals?: number;
  nowMs?: number;
  deps?: ShadowEvalSyncDeps;
} = {}): Promise<ShadowEvalSyncResult> {
  const runsDir = resolveRouterRunsDir(opts.runsDir);
  const deps = opts.deps ?? {};
  const sourcesFn = deps.sources ?? defaultSources;
  const outcomesFn = deps.outcomes ?? defaultOutcomes;
  const qualityFn = deps.quality ?? defaultQuality;
  const weightsFn = deps.weights ?? defaultWeights;
  const evaluate = deps.evaluate ?? evaluateShadowPolicy;
  const record = deps.record ?? recordShadowPolicyDecision;
  const maxEvals = Math.max(1, Math.min(MAX_SHADOW_EVALS_PER_RUN, Math.trunc(opts.maxEvals ?? MAX_SHADOW_EVALS_PER_RUN)));

  const journalPath = join(runsDir, SHADOW_REQUESTS_LEDGER_RELATIVE);
  const statePath = join(runsDir, SHADOW_EVAL_STATE_RELATIVE);
  const baseOffset = (await readSyncState(statePath)) ?? 0;

  const range = await readJournalRange(journalPath, baseOffset, MAX_REQUEST_BYTES_PER_RUN);
  if (range.state !== 'read') {
    return { state: range.state, requests_seen: 0, invalid_rows: 0, evaluated: 0, failed: 0, deferred_rows: 0, offset: baseOffset };
  }

  // Walk the complete-lines window once, tracking each line's absolute end
  // offset so the watermark can stop exactly after the last finished row.
  // range.text always ends at a newline, so split's last element is the
  // empty tail — every earlier element is one complete line plus its '\n',
  // blank lines included (they still cost their newline byte).
  const windowStart = range.end - Buffer.byteLength(range.text, 'utf8');
  const entries: { end: number; row: ShadowRouteRequestRow | null }[] = [];
  let lineStart = windowStart;
  let invalidRows = 0;
  const parts = range.text.split('\n');
  for (let i = 0; i < parts.length - 1; i++) {
    const line = parts[i]!;
    const end = lineStart + Buffer.byteLength(line, 'utf8') + 1; // + the '\n' that terminated it
    let row: ShadowRouteRequestRow | null = null;
    try {
      const parsed: unknown = JSON.parse(line);
      row = parseShadowRouteRequestRow(parsed);
    } catch { /* malformed JSON or row: counted below */ }
    if (row === null) invalidRows += 1;
    entries.push({ end, row });
    lineStart = end;
  }

  let evaluated = 0, failed = 0, deferredRows = 0, finished = 0;
  let offset = baseOffset;
  let evidence: {
    sources: RouteSources; outcomes: readonly RouterOutcome[]; quality: readonly ControllerQualityReceipt[];
    policies: readonly ShadowPolicyName[]; weightTable: ReadonlyMap<string, number> | null;
  } | null = null;
  let evidenceFailed = false;
  const validRemaining = (from: number): number => {
    let n = 0;
    for (let j = from; j < entries.length; j++) if (entries[j]!.row !== null) n += 1;
    return n;
  };

  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    if (opts.signal?.aborted || evidenceFailed || evaluated + failed >= maxEvals) {
      deferredRows = validRemaining(i);
      break;
    }
    if (entry.row === null) { offset = entry.end; finished += 1; continue; } // malformed: permanently skipped
    if (evidence === null) {
      try {
        const [sources, outcomes, quality] = await Promise.all([sourcesFn(runsDir), outcomesFn(runsDir), qualityFn(runsDir)]);
        // The tune-weights evidence read is best-effort beside the
        // required three: a failed or empty weights journal means no
        // proposals to replay, so tune-weights simply records nothing
        // that run — it must never defer the shared evaluation.
        let weightRead: TuneWeightTableRead | null = null;
        try { weightRead = await weightsFn(runsDir); } catch { weightRead = null; }
        const weightTable = weightRead !== null && weightRead.state === 'read' && weightRead.weights.size > 0
          ? weightRead.weights : null;
        evidence = {
          sources, outcomes, quality, weightTable,
          // tokens-per-merge, ci-first-pass, wall-time-per-merge,
          // review-acceptance, merge-latency, empty-finish-rate,
          // merge-queue-friction, review-load, launch-failure-rate,
          // provider-wall-rate, empty-error-rate,
          // pool-throttle-rate, queue-wait, nonzero-exit-rate,
          // revert-rate, publish-yield, empty-starvation-rate,
          // pool-pct-per-merge, publish-wait, diff-size and
          // session-handoff-rate rank on the same outcome fold the
          // class-failure-avoidance policy already requires, so
          // they evaluate unconditionally beside it; tune-weights joins
          // only while the weights journal retains a usable proposal.
          policies: weightTable === null
            ? [DEFAULT_SHADOW_POLICY, TOKENS_PER_MERGE_SHADOW_POLICY, CI_FIRST_PASS_SHADOW_POLICY, WALL_TIME_PER_MERGE_SHADOW_POLICY, REVIEW_ACCEPTANCE_SHADOW_POLICY, MERGE_LATENCY_SHADOW_POLICY, EMPTY_FINISH_RATE_SHADOW_POLICY, MERGE_QUEUE_FRICTION_SHADOW_POLICY, REVIEW_LOAD_SHADOW_POLICY, LAUNCH_FAILURE_RATE_SHADOW_POLICY, PROVIDER_WALL_RATE_SHADOW_POLICY, EMPTY_ERROR_RATE_SHADOW_POLICY, POOL_THROTTLE_RATE_SHADOW_POLICY, QUEUE_WAIT_SHADOW_POLICY, NONZERO_EXIT_RATE_SHADOW_POLICY, REVERT_RATE_SHADOW_POLICY, PUBLISH_YIELD_SHADOW_POLICY, EMPTY_STARVATION_RATE_SHADOW_POLICY, POOL_PCT_PER_MERGE_SHADOW_POLICY, PUBLISH_WAIT_SHADOW_POLICY, DIFF_SIZE_SHADOW_POLICY, SESSION_HANDOFF_RATE_SHADOW_POLICY, LAUNCH_GIVE_UP_RATE_SHADOW_POLICY, BREAK_MASTER_RATE_SHADOW_POLICY, CI_WALL_SHADOW_POLICY, BATCH_RETRY_RATE_SHADOW_POLICY, NOOP_RATE_SHADOW_POLICY, COST_PER_MERGE_SHADOW_POLICY, CACHE_WRITE_SHARE_SHADOW_POLICY, RECOVERY_RESPAWN_RATE_SHADOW_POLICY, LAUNCH_FOOTPRINT_SHADOW_POLICY, CPU_FOOTPRINT_SHADOW_POLICY, MEMORY_HEADROOM_SHADOW_POLICY, PASSK_SHADOW_POLICY, NODE_FAILURE_RATE_SHADOW_POLICY, SESSION_POOL_LEASE_RATE_SHADOW_POLICY]
            : [DEFAULT_SHADOW_POLICY, TUNE_WEIGHTS_SHADOW_POLICY, TOKENS_PER_MERGE_SHADOW_POLICY, CI_FIRST_PASS_SHADOW_POLICY, WALL_TIME_PER_MERGE_SHADOW_POLICY, REVIEW_ACCEPTANCE_SHADOW_POLICY, MERGE_LATENCY_SHADOW_POLICY, EMPTY_FINISH_RATE_SHADOW_POLICY, MERGE_QUEUE_FRICTION_SHADOW_POLICY, REVIEW_LOAD_SHADOW_POLICY, LAUNCH_FAILURE_RATE_SHADOW_POLICY, PROVIDER_WALL_RATE_SHADOW_POLICY, EMPTY_ERROR_RATE_SHADOW_POLICY, POOL_THROTTLE_RATE_SHADOW_POLICY, QUEUE_WAIT_SHADOW_POLICY, NONZERO_EXIT_RATE_SHADOW_POLICY, REVERT_RATE_SHADOW_POLICY, PUBLISH_YIELD_SHADOW_POLICY, EMPTY_STARVATION_RATE_SHADOW_POLICY, POOL_PCT_PER_MERGE_SHADOW_POLICY, PUBLISH_WAIT_SHADOW_POLICY, DIFF_SIZE_SHADOW_POLICY, SESSION_HANDOFF_RATE_SHADOW_POLICY, LAUNCH_GIVE_UP_RATE_SHADOW_POLICY, BREAK_MASTER_RATE_SHADOW_POLICY, CI_WALL_SHADOW_POLICY, BATCH_RETRY_RATE_SHADOW_POLICY, NOOP_RATE_SHADOW_POLICY, COST_PER_MERGE_SHADOW_POLICY, CACHE_WRITE_SHARE_SHADOW_POLICY, RECOVERY_RESPAWN_RATE_SHADOW_POLICY, LAUNCH_FOOTPRINT_SHADOW_POLICY, CPU_FOOTPRINT_SHADOW_POLICY, MEMORY_HEADROOM_SHADOW_POLICY, PASSK_SHADOW_POLICY, NODE_FAILURE_RATE_SHADOW_POLICY, SESSION_POOL_LEASE_RATE_SHADOW_POLICY],
        };
      } catch {
        evidenceFailed = true;
        deferredRows = validRemaining(i);
        break;
      }
    }
    // A request row is atomic across its policy set: it starts only when
    // every policy's record fits the per-run cap, so the watermark never
    // passes a half-evaluated row. The effective cap floors at the policy
    // count so a tiny maxEvals cannot stall the journal forever.
    const rowCap = Math.max(maxEvals, evidence.policies.length);
    if (evaluated + failed + evidence.policies.length > rowCap) {
      deferredRows = validRemaining(i);
      break;
    }
    for (const policy of evidence.policies) {
      try {
        const shadow: ShadowPolicyRecord = evaluate(entry.row.request, evidence.sources, { lane: entry.row.live?.lane ?? null }, evidence.outcomes, {
          nowMs: opts.nowMs ?? Date.now(), qualityReceipts: evidence.quality, policy,
          ...(policy === TUNE_WEIGHTS_SHADOW_POLICY && evidence.weightTable !== null ? { weights: evidence.weightTable } : {}),
        });
        await record(runsDir, shadow);
        evaluated += 1;
      } catch {
        failed += 1;
      }
    }
    offset = entry.end;
    finished += 1;
  }

  if (offset !== baseOffset) await writeSyncState(runsDir, offset);
  const hasValidPending = validRemaining(finished) > 0;
  return {
    state: evidenceFailed && evaluated === 0 && hasValidPending ? 'deferred' : 'read',
    requests_seen: entries.length, invalid_rows: invalidRows, evaluated, failed,
    deferred_rows: deferredRows, offset,
  };
}
