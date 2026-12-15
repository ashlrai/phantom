/**
 * Order-results bridge owed receipts → self-improvement backlog items.
 *
 * `phm fleet order-results --apply` (src/cli/fleet-order-results.ts →
 * src/core/fleet/order-result-bridge.ts) is the Slack order → work-board
 * result bridge: for every MASON-INBOX order that carries the
 * `[leader-network:<64hex>]` request tag, cites a job the order trace
 * proves `merged` with a github pull URL, and resolves to a work-board
 * item through the durable leader-network route state, it writes one
 * `verified {artifact: <PR url>}` receipt through postBusReply — the
 * same writer `ashlr fleet work-result` uses — and appends one
 * {key, status:'written', itemId, jobId, replyId, artifact, at} row to
 * <runsDir>/queue/order-results.jsonl under the fleet runs directory
 * (~/.ashlr-runs or $ASHLR_RUNS_DIR). The board notifier then sees the
 * VERIFIED evidence and posts the result to the order's source Slack
 * thread.
 *
 * The ledger records only successes: a row is appended only after the
 * writer returns a durable receipt ('posted' or 'duplicate'), so a
 * failed write leaves no row and is retried on the next pass — and
 * nothing schedules the verb at all (it is absent from the self-tick
 * step list and every LaunchAgent), so receipts owed simply accumulate
 * until somebody runs --apply. Until now the file's only reader was
 * the writer's own dedupe scan (readOrderResultsLedger, called inside
 * applyOrderResults under the local-store lock): a point-in-time "have
 * we already recorded this key" check that never folds a recurrence.
 * A fleet whose tagged Slack orders keep merging jobs while no verified
 * result receipt ever lands looks like quiet passes — every affected
 * order's owner notification through the board is silently missing
 * while the machinery reports success.
 *
 * orderResultsBacklogItems carries the bridge's own plan into
 * discoverBacklog: it recomputes planOrderResults over readOrderTrace
 * with leaderNetworkItemResolver — the exact (order, merged job) pairs
 * --apply would attempt — diffs the planned keys against the ledger's
 * 'written' set, and reads each owed job's merge stamp off the order
 * trace's own jobs.jsonl fold — the same merge evidence that planned
 * the receipt — so the feed makes one ledger pass per discovery, not
 * two. A planned receipt with no 'written' row whose job merged more
 * than ORDER_RESULTS_OWED_MS ago is evidence the pipeline has had days
 * to deliver and did not; fresher owed receipts and receipts whose
 * merge stamp cannot be resolved are context, never evidence —
 * unknown stays unknown.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. The trace, the route state, the ledger and the jobs
 *    ledger are read once each; nothing is written and no lock,
 *    process or network is touched. A missing inbox, prompt corpus or
 *    jobs ledger degrades the trace's own source states — the fold
 *    still plans on what it found and the prompt names the degraded
 *    sources instead of assuming the owed set is complete.
 *  - The plan counts only under the writer's contract: planOrderResults
 *    itself decides eligibility (slack source, requestId present,
 *    resolvable item, merged job, github pull URL), so orders the
 *    bridge cannot serve by design — untagged headings, non-Slack
 *    sources, unresolved routes, jobs without PR urls — never appear
 *    as owed. Ledger rows count only as 'written' keys under the
 *    writer's own reader; malformed lines are skipped exactly as the
 *    dedupe scan skips them.
 *  - Owed means planned-minus-written, not failed: applyOrderResults
 *    retries forever and records nothing on failure, so an owed
 *    receipt is equally "the verb never ran" and "every pass's write
 *    for this item failed" — the prompt names both hypotheses plus
 *    the resolver-drift edge instead of guessing which.
 *  - Emission needs recorded depth: one owed-receipts cell only when
 *    at least ORDER_RESULTS_OWED_MIN receipts are stale by merge stamp
 *    inside the window, and one ledger-unreadable cell only when the
 *    dedupe ledger itself cannot be read while receipts are planned —
 *    every apply pass then fails at the same read, so no receipt can
 *    ever be recorded. A missing ledger is a clean empty source (a
 *    fresh install owes whatever it has planned), never degraded.
 *  - Merge stamps come from the order trace's own fold of
 *    metrics/jobs.jsonl — the same rows that proved each job merged —
 *    so a receipt's staleness is measured on the evidence that planned
 *    it, never a second dialect's re-derivation. A merged job whose
 *    evidence carried no parseable stamp reports unknown age and never
 *    emits on it alone.
 *  - The bridge, the trace, the route state and both ledgers describe
 *    this install's machinery and carry no repository column, so like
 *    the sibling fleet-evidence feeds items emit only when the
 *    backlog's repo name is the fleet's own.
 *  - Request ids, item ids, reply ids and ledger keys are dedupe
 *    identity, never prompt content; prompts quote order stamps, job
 *    ids and the validated github pull URL only, scrubbed and capped.
 *  - Dedup is downstream. Each cell's item id hashes the cell kind
 *    only, so a refresh re-derives the same id while the condition
 *    persists — the stored prompt re-asserts with the current counts —
 *    and a drained owed set or a readable ledger simply stops
 *    re-adding.
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import {
  leaderNetworkItemResolver,
  planOrderResults,
  readOrderResultsLedger,
} from '../fleet/order-result-bridge.js';
import { readOrderTrace, type OrderTraceV1 } from '../fleet/order-trace.js';
import { scrubSecrets } from '../util/scrub.js';

/** The fleet's own repository label: order machinery evidence is this install's, never another target's. */
const FLEET_REPO_NAME = 'phantom';
/**
 * Owed grace: the verb is manual and unscheduled, so a receipt owed
 * more than three days after its job's merge stamp means the pipeline
 * has had repeated opportunities to deliver and did not — days, not
 * hours, because a hand-run verb legitimately sits for a day or two.
 */
export const ORDER_RESULTS_OWED_MS = 72 * 60 * 60 * 1000;
/** The owed-receipts cell emits at this many stale receipts; each is already a completed non-delivery. */
export const ORDER_RESULTS_OWED_MIN = 1;
/** Example receipts quoted inside one prompt. */
const MAX_EXAMPLES = 5;
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** Per-field cap for scrubbed quoted values. */
const FIELD_MAX = 160;

export interface OrderResultsItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Runs dir holding queue/, leader/ and metrics/; $ASHLR_RUNS_DIR wins when set and non-empty, else <home>/.ashlr-runs. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Clock judging owed staleness and the trace stamp (default: now). */
  now?: Date;
}

/** One planned receipt the ledger has no 'written' row for. */
export interface OwedOrderResult {
  /** The writer's dedupe identity `<requestId>:<jobId>` — never quoted. */
  key: string;
  jobId: string;
  /** Inbox entry stamp of the citing order ('YYYY-MM-DD HH:mm'), prompt context only. */
  orderAt: string | null;
  /** The validated github pull URL the merge evidence carried. */
  artifact: string;
  /** Merge stamp in epoch ms from the order trace's merge fold; null = unknown, never stale. */
  mergedAtMs: number | null;
}

/** The emit-worthy cell: owed receipts stale by merge stamp. */
export interface OrderResultsCell {
  kind: 'owed-receipts';
  /** Owed receipts whose merge stamp is older than ORDER_RESULTS_OWED_MS. */
  stale: number;
  /** Owed receipts inside the grace window. */
  fresh: number;
  /** Owed receipts whose merge stamp could not be resolved. */
  unknownAge: number;
  /** Every receipt the plan covers right now (written and owed alike). */
  planned: number;
  /** Of those, how many already carry a 'written' ledger row. */
  delivered: number;
  /** Distinct keys the ledger has ever recorded 'written'. */
  written: number;
  /** Trace source states, for the degraded-evidence note. */
  sources: OrderTraceV1['sources'];
  /** Up to MAX_EXAMPLES stale receipts, oldest merge first. */
  examples: OwedOrderResult[];
}

/** The repository name the fleet machinery records: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

const flat = (value: string): string => scrubSecrets(value).replace(/\s+/g, ' ').trim();

/**
 * Pure: split the owed set by merge-stamp staleness and emit the cell
 * only at the bar. Stale means a resolved merge stamp more than
 * ORDER_RESULTS_OWED_MS behind the clock; fresh and unknown-age owed
 * receipts are context the prompt quotes, never evidence.
 */
export function orderResultCells(
  owed: readonly OwedOrderResult[],
  ctx: { planned: number; delivered: number; written: number; sources: OrderTraceV1['sources']; nowMs: number },
): OrderResultsCell[] {
  const staleList = owed
    .filter((r) => r.mergedAtMs !== null && ctx.nowMs - r.mergedAtMs > ORDER_RESULTS_OWED_MS)
    .sort((a, b) => (a.mergedAtMs ?? 0) - (b.mergedAtMs ?? 0));
  if (staleList.length < ORDER_RESULTS_OWED_MIN) return [];
  const staleKeys = new Set(staleList.map((r) => r.key));
  let fresh = 0;
  let unknownAge = 0;
  for (const r of owed) {
    if (staleKeys.has(r.key)) continue;
    if (r.mergedAtMs === null) unknownAge += 1;
    else fresh += 1;
  }
  return [{
    kind: 'owed-receipts',
    stale: staleList.length,
    fresh,
    unknownAge,
    planned: ctx.planned,
    delivered: ctx.delivered,
    written: ctx.written,
    sources: ctx.sources,
    examples: staleList.slice(0, MAX_EXAMPLES),
  }];
}

const sourceNote = (sources: OrderTraceV1['sources']): string => {
  const degraded = (Object.entries(sources) as Array<[string, string]>).filter(([, s]) => s !== 'healthy');
  if (degraded.length === 0) return '';
  return ` The order trace itself reported degraded evidence — ${degraded.map(([k, s]) => `${k}: ${s}`).join(', ')} — so the owed set may undercount what actually merged.`;
};

function owedPrompt(cell: OrderResultsCell): string {
  const examples = cell.examples
    .map((r) => `- order ${r.orderAt ?? 'unknown date'} → job ${flat(r.jobId).slice(0, FIELD_MAX)} → ${flat(r.artifact).slice(0, FIELD_MAX)}`)
    .join('\n');
  const context = [
    cell.fresh > 0 ? `${cell.fresh} further owed receipt${cell.fresh === 1 ? ' is' : 's are'} inside the ${Math.round(ORDER_RESULTS_OWED_MS / 3_600_000)}-hour grace window` : '',
    cell.unknownAge > 0 ? `${cell.unknownAge} owed receipt${cell.unknownAge === 1 ? ' has' : 's have'} no resolvable merge stamp in jobs.jsonl — unknown stays unknown, they are context only` : '',
  ].filter((s) => s !== '').join('; ');
  return [
    `Phantom's Slack order → work-board result bridge has receipts it never delivered — the self-improvement work this backlog exists for.`,
    '',
    `${cell.stale} verified-result receipt${cell.stale === 1 ? ' is' : 's are'} owed: orders tagged [leader-network:<hash>] whose cited jobs the order trace proves merged with a github pull URL, whose work-board item resolves through the durable route state, and which have no 'written' row in the order-results ledger although the merge stamp is more than ${Math.round(ORDER_RESULTS_OWED_MS / 3_600_000)} hours old. The current plan covers ${cell.planned} receipt${cell.planned === 1 ? '' : 's'} — ${cell.delivered} already recorded 'written', ${cell.stale + cell.fresh + cell.unknownAge} still owed — and the ledger holds ${cell.written} distinct key${cell.written === 1 ? '' : 's'} 'written' in total.${context !== '' ? ` ${context}.` : ''}${sourceNote(cell.sources)}`,
    '',
    'Stale owed receipts (oldest merge first):',
    examples,
    '',
    'The evidence is queue/order-results.jsonl under the fleet runs directory (~/.ashlr-runs or $ASHLR_RUNS_DIR): applyOrderResults in src/core/fleet/order-result-bridge.ts appends one {key, status:\'written\', itemId, jobId, replyId, artifact, at} row per receipt only after postBusReply returns a durable outcome, and readOrderResultsLedger dedupes on those keys under the local-store lock. The verb itself — `phm fleet order-results --apply` (src/cli/fleet-order-results.ts) — is manual: nothing in the self-tick step list or any LaunchAgent runs it, so owed receipts accumulate until somebody applies. planOrderResults decides eligibility from the order trace (readOrderTrace over MASON-INBOX.md, the prompt corpus and metrics/jobs.jsonl) plus leaderNetworkItemResolver over leader/network-state.json; this feed recomputes exactly that plan and diffs it against the ledger — the same functions the writer uses, so the owed set cannot disagree with what --apply would attempt.',
    '',
    'An owed receipt is equally "the verb never ran since the merge" and "every apply pass\'s write for this item failed" — applyOrderResults counts a throw or a non-durable reply outcome as failed, writes no row, and retries forever with no pass journal, so a persistently refused postBusReply looks identical to a bridge nobody runs. Find which side owns the stall before changing anything: check whether queue/order-results.jsonl has recent \'written\' rows at all (a dead verb leaves the file empty or old; a live verb with per-item failures keeps writing other receipts), whether the owed items\' routes still resolve in leader/network-state.json (a resolver that fails at apply time but succeeds now manufactures owed receipts that were never attempted), and whether postBusReply is refusing these item ids specifically (the work-board reply path in src/core/fleet/bus-reply-post.ts and the board\'s evidence reader in src/core/comms/work-item-bus-evidence.ts). Wiring the verb into a scheduled pass is a candidate fix only if the evidence shows the bridge is simply never run — it is repo-owned self-tick machinery, not pinned ops-side code.',
    '',
    'If the next discovery pass shows the owed set drained — receipts written, orders rotated out of the bounded inbox, or the bridge scheduled — report no-change and name the evidence.',
  ].join('\n');
}

function unreadablePrompt(planned: number): string {
  return [
    `Phantom's order-results dedupe ledger cannot be read — every apply pass fails at the same read and no verified-result receipt can ever be recorded.`,
    '',
    planned > 0
      ? `The bridge would attempt ${planned} receipt${planned === 1 ? '' : 's'} right now, and readOrderResultsLedger in src/core/fleet/order-result-bridge.ts threw on queue/order-results.jsonl under the fleet runs directory — a non-ENOENT failure (permissions, I/O, a non-regular file), since a missing file reads as a clean empty ledger. applyOrderResults wraps the whole read in its failure count, so --apply reports 'failed' forever and appends nothing: every planned receipt stays owed and Mason's order results never reach the work board's VERIFIED evidence.`
      : `The bridge would attempt no receipts right now, but queue/order-results.jsonl under the fleet runs directory threw a non-ENOENT read failure in readOrderResultsLedger (src/core/fleet/order-result-bridge.ts) — the next planned receipt will fail the same way.`,
    '',
    'Find which side owns it before changing anything: inspect the ledger path\'s type and permissions under the runs dir (a directory or unreadable file at queue/order-results.jsonl reproduces this exactly), and check whether sibling queue/ ledgers read cleanly — a runs-dir-wide permission problem is bigger than this feed. The writer contract is append-only JSONL dedupe on \'written\' rows; repair the path or the reader, never fabricate rows.',
    '',
    'If the ledger reads cleanly on the next pass — permissions restored, the stray file removed — report no-change and name the evidence.',
  ].join('\n');
}

/**
 * Backlog items for the order-results bridge's owed receipts and an
 * unreadable dedupe ledger. Total: any read or parse failure yields no
 * items rather than throwing into discovery.
 */
export async function orderResultsBacklogItems(opts: OrderResultsItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const home = opts.homeDir ?? homedir();
    // Same precedence the sibling fleet-evidence feeds apply: explicit
    // dir, then a non-empty ASHLR_RUNS_DIR, then ~/.ashlr-runs.
    const envRuns = process.env['ASHLR_RUNS_DIR']?.trim();
    const runsDir = opts.runsDir ?? (envRuns !== undefined && envRuns !== '' ? envRuns : join(home, '.ashlr-runs'));
    const nowMs = (opts.now ?? new Date()).getTime();

    const trace = await readOrderTrace({ runsDir, now: () => nowMs });
    const planned = planOrderResults(trace, leaderNetworkItemResolver(runsDir));

    // The writer's own dedupe read: ENOENT is a clean empty ledger, any
    // other failure means every apply pass fails at the same read.
    let written: Set<string>;
    try {
      written = readOrderResultsLedger(runsDir);
    } catch {
      if (planned.length === 0) return [];
      return [{
        id: `fleet-order-results-${createHash('sha256').update('order-results:ledger-unreadable').digest('hex').slice(0, 16)}`,
        title: 'Order-results ledger unreadable — verified receipts cannot be recorded'.slice(0, MAX_TITLE_CHARS),
        prompt: unreadablePrompt(planned.length),
        area: 'order-results',
        priority: 3,
        ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
      }];
    }

    if (planned.length === 0) return [];

    // Order stamp per request id for prompt context (the plan carries
    // no timestamps of its own).
    const orderAtByRequest = new Map<string, string>();
    for (const order of trace.orders) {
      if (order.requestId !== undefined && !orderAtByRequest.has(order.requestId)) orderAtByRequest.set(order.requestId, order.at);
    }

    const owedPlan = planned.filter((p) => !written.has(p.key));
    if (owedPlan.length === 0) return [];

    // Merge stamps for the owed jobs, from the same jobs.jsonl fold the
    // trace already ran — every planned jobId is a trace order job, so
    // the trace's own merge stamp covers the whole owed set. A merged
    // job whose evidence carried no parseable stamp stays absent here,
    // which is context, never stale evidence.
    const mergedAtByJob = new Map<string, number>();
    for (const order of trace.orders) {
      for (const job of order.jobs) {
        if (job.mergedAt === undefined || mergedAtByJob.has(job.id)) continue;
        const ms = Date.parse(job.mergedAt);
        if (Number.isFinite(ms)) mergedAtByJob.set(job.id, ms);
      }
    }

    const owed: OwedOrderResult[] = owedPlan.map((p) => ({
      key: p.key,
      jobId: p.jobId,
      orderAt: orderAtByRequest.get(p.requestId) ?? null,
      artifact: p.artifact,
      mergedAtMs: mergedAtByJob.get(p.jobId) ?? null,
    }));

    const cells = orderResultCells(owed, {
      planned: planned.length,
      delivered: planned.length - owedPlan.length,
      written: written.size,
      sources: trace.sources,
      nowMs,
    });
    return cells.map((cell) => ({
      id: `fleet-order-results-${createHash('sha256').update(`order-results:${cell.kind}`).digest('hex').slice(0, 16)}`,
      title: `Order-result receipts owed for ${cell.stale} merged-job Slack order${cell.stale === 1 ? '' : 's'}`.slice(0, MAX_TITLE_CHARS),
      prompt: owedPrompt(cell),
      area: 'order-results',
      priority: 3,
      ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
    }));
  } catch {
    return [];
  }
}
