/**
 * dispatchd admission-ranking snapshot → self-improvement backlog items.
 *
 * The fleet dispatcher's admission pass ranks every ready.tsv candidate
 * each tick and persists the verdict to queue/ranking.json under the runs
 * directory (~/.ashlr-runs or $ASHLR_RUNS_DIR). The pinned dispatcher
 * (contrib/mac/dispatchd.py is this repository's source candidate for it)
 * writes one small document through jsave — an atomic tmp+rename — on
 * every tick that reaches the candidate block (skipped while paused,
 * disk-stopped or incident-gated):
 *
 *   {"at": 1764400000, "decisions": [
 *     {"job": "RQ-…", "mergeRate": 0.62, "sampledLaunches": 4,
 *      "unknownLaunches": 1, "score": 0.62,
 *      "reason": "observed_merge_rate_24h", "outcome": "ready"}, …]}
 *
 * Each decision is launch_precheck.admission_rank's verdict for one
 * candidate: the 24h yield-group join over metrics/jobs.jsonl resolves
 * each (job-prefix, tier, lane) cohort's launches to merge outcomes, and
 * the reason records which evidence the score rests on —
 * 'observed_merge_rate_24h' when at least one cohort launch resolved,
 * 'unknown_outcomes' when the cohort launched but nothing resolved
 * (score floored at 0.1), 'unknown_sample' when the cohort has no 24h
 * launches at all (score optimistic at 1.0), and the DONE-NOOP
 * retirements ('already-merged', 'target_pr_merged',
 * 'target_pr_closed') the same pass records as jobs.jsonl outcome rows.
 *
 * Until now the file's only reader was src/core/queue/batches.ts — a
 * point-in-time report that accepts the document only while it is under
 * five minutes old. No fold ever asked the trend question the snapshot
 * answers every tick: can the ranker actually score the ready queue?
 * When most candidates carry unknown-evidence reasons the merge-rate
 * prior never engages — queue order degenerates to bucket, size-hint
 * and repo-turn arbitration — and the fleet keeps minting and
 * dispatching work it cannot distinguish by measured yield. That is
 * the self-improvement blind spot this feed carries into
 * discoverBacklog so `phm improve discover` and the scheduler's
 * autoDiscover queue the investigation exactly like the sibling
 * fleet-evidence feeds beside it.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. The file is read once through readLedgerFile's bounded
 *    no-follow read; nothing is written and no process, network or
 *    launchctl is touched. A missing, unreadable, oversized or
 *    non-regular file yields no items — a dispatcher revision that
 *    stopped writing the ranking, or a fresh install whose first
 *    admission pass has not landed, simply has no evidence.
 *  - The document counts only under the writer's contract: a plain
 *    JSON object (jsave's json.dump shape — never JSONL) with a
 *    finite positive `at` epoch-seconds stamp and a `decisions` array
 *    whose entries carry the writer's own fields — a safe job id,
 *    mergeRate null-or-[0,1], nonnegative integer sampled/unknown
 *    launch counts, a score in [0.1, 1], and the closed reason/outcome
 *    vocabularies. Entries failing that contract are skipped and
 *    counted, never guessed.
 *  - Fresh means the admission pass still runs. `at` is rewritten on
 *    every candidate pass, so a stamp inside RANKING_FRESH_MS of the
 *    clock is live evidence; an older stamp means the pass has not
 *    run — paused, disk-stopped, gated, or a dead dispatcher, each a
 *    different failure the sibling tick and health feeds own — and a
 *    future stamp is off-contract.
 *  - The file is a snapshot, not a journal: it records only the
 *    newest pass's candidate set. A job absent from it either
 *    launched, left ready.tsv, or the pass has not run since; the
 *    prompts say so instead of assuming the set is cumulative.
 *  - Emission needs recorded depth, not mere presence: one
 *    unknown-evidence cell when unknown-reason jobs are both numerous
 *    and dominant across the ready set, and one unresolved-outcome
 *    cell when enough ready jobs sit at 'unknown_outcomes' — the
 *    reason the ranker itself floors at 0.1. DONE-NOOP retirements
 *    count as context only: each already wrote its own jobs.jsonl
 *    outcome row.
 *  - The writer is ops-side: dispatchd.py and launch_precheck.py are
 *    pinned, Security-reviewed machinery agents never edit live, and
 *    this feed reads the install's record regardless of which
 *    revision is pinned. Prompts therefore scope the fix to what this
 *    repository owns — the queue producers minting the specs, the
 *    jobs.jsonl outcome evidence the join reads, and the cohort-key
 *    vocabulary — and keep pinned/owner-side causes named as
 *    evidence, not assumed away.
 *  - Dedup is downstream. The item id hashes the cell kind only —
 *    there is exactly one ranking per install — so a refresh
 *    re-derives the same id while the condition persists and a
 *    recovered ranker simply stops re-adding.
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { readLedgerFile } from '../router/outcomes.js';

/** The fleet's own repository label: dispatcher evidence is this install's machinery, never another target's. */
const FLEET_REPO_NAME = 'phantom';
/**
 * Freshness bound on `at`. dispatchd's candidate pass runs every
 * healthy tick — far more often than the sibling snapshot feed's
 * liveness phase — so thirty minutes is far past any healthy cadence
 * while still admitting a dispatcher that ticks slowly under load; an
 * older stamp means the pass itself has not run, which is the paused,
 * gated or dead-dispatcher evidence the sibling feeds own.
 */
export const RANKING_FRESH_MS = 30 * 60_000;
/**
 * The starvation cell emits only when unknown-evidence jobs are both
 * numerous and dominant: at least this many distinct job ids AND at
 * least RANKING_UNKNOWN_MIN_SHARE of every 'ready' decision. Unseen
 * cohorts are ordinary for a young fleet or novel work, so presence
 * alone is never evidence — dominance is.
 */
export const RANKING_UNKNOWN_MIN_JOBS = 8;
export const RANKING_UNKNOWN_MIN_SHARE = 0.5;
/**
 * The unresolved-outcome cell emits at this many distinct ready jobs
 * sitting at 'unknown_outcomes' — cohorts whose 24h launches all lack
 * a resolved verdict, the reason the ranker floors at score 0.1.
 */
export const RANKING_UNRESOLVED_MIN_JOBS = 5;
/** The document is bounded by the writer's own 10 000-decision cap at ~200 bytes each; the sibling reader uses 4 MiB. */
const RANKING_MAX_BYTES = 4 * 1024 * 1024;
/** The writer's own decision cap (queue/batches.ts rankingSchema). */
const RANKING_MAX_DECISIONS = 10000;
/** Journal path under the runs dir: queue/ranking.json, the writer's own location. */
export const RANKING_RELATIVE = join('queue', 'ranking.json');
/** Job ids name queue rows; the same bounded shape the sibling jobs-ledger readers enforce. */
const SAFE_JOB_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** Reason tallies quoted inside one prompt. */
const MAX_REASON_BUCKETS = 6;
/** Example job ids quoted inside one prompt. */
const MAX_EXAMPLES = 5;

const REASONS = new Set([
  'observed_merge_rate_24h', 'unknown_sample', 'unknown_outcomes',
  'target_pr_merged', 'target_pr_closed', 'already-merged',
]);
const OUTCOMES = new Set(['ready', 'DONE-NOOP']);
/** The two reasons that mean the merge-rate prior could not score the job. */
const UNKNOWN_REASONS = new Set(['unknown_sample', 'unknown_outcomes']);

export interface RankingItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Runs dir holding queue/ranking.json; $ASHLR_RUNS_DIR wins when set. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Document override (default: <runsDir>/queue/ranking.json). */
  rankingPath?: string;
  /** Clock judging freshness (default: now). */
  now?: Date;
}

/** One validated decision: the ranker's recorded verdict for a single ready candidate. */
export interface RankingDecision {
  job: string;
  reason: string;
  outcome: string;
  mergeRate: number | null;
  sampledLaunches: number;
  unknownLaunches: number;
  score: number;
}

/** The validated document: when the pass ran and every contract-valid decision it recorded. */
export interface RankingSnapshot {
  /** `at` as epoch ms. */
  atMs: number;
  decisions: RankingDecision[];
  /** Entries that failed the writer's contract and were skipped. */
  malformed: number;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const isNonNegInt = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0;

/**
 * Pure: validate the ranking document against the writer's contract.
 * jsave emits one JSON object (never JSONL); the fold needs a finite
 * positive `at` epoch-seconds stamp and a `decisions` array whose
 * entries carry the writer's own fields — everything else returns null
 * or is skipped and counted, never guessed.
 */
export function parseRankingDocument(text: string): RankingSnapshot | null {
  let doc: unknown;
  try { doc = JSON.parse(text); } catch { return null; }
  if (!isRecord(doc)) return null;
  const at = doc['at'];
  if (typeof at !== 'number' || !Number.isFinite(at) || at <= 0) return null;
  const rawDecisions = doc['decisions'];
  if (!Array.isArray(rawDecisions)) return null;
  const decisions: RankingDecision[] = [];
  let malformed = 0;
  for (const value of rawDecisions.slice(0, RANKING_MAX_DECISIONS)) {
    if (!isRecord(value)) { malformed++; continue; }
    const job = value['job'];
    const reason = value['reason'];
    const outcome = value['outcome'];
    const mergeRate = value['mergeRate'];
    const sampledLaunches = value['sampledLaunches'];
    const unknownLaunches = value['unknownLaunches'];
    const score = value['score'];
    if (typeof job !== 'string' || !SAFE_JOB_ID.test(job) ||
        typeof reason !== 'string' || !REASONS.has(reason) ||
        typeof outcome !== 'string' || !OUTCOMES.has(outcome) ||
        !(mergeRate === null || (typeof mergeRate === 'number' && mergeRate >= 0 && mergeRate <= 1)) ||
        !isNonNegInt(sampledLaunches) || !isNonNegInt(unknownLaunches) ||
        typeof score !== 'number' || !Number.isFinite(score) || score < 0.1 || score > 1) {
      malformed++;
      continue;
    }
    decisions.push({ job, reason, outcome, mergeRate, sampledLaunches, unknownLaunches, score });
  }
  if (rawDecisions.length > RANKING_MAX_DECISIONS) malformed += rawDecisions.length - RANKING_MAX_DECISIONS;
  return { atMs: at * 1000, decisions, malformed };
}

/** The repository name the fleet machinery records: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

const iso = (ms: number): string => new Date(ms).toISOString();

/** The two emit-worthy cells; they need different investigations so they never share one. */
export type RankingCellKind = 'unknown-evidence' | 'unresolved-outcomes';

/** One emitted cell: the ready set's recorded evidence starvation, split by failure mode. */
export interface RankingCell {
  kind: RankingCellKind;
  /** Distinct job ids inside the cell. */
  jobs: number;
  /** 'ready' decisions inside the snapshot (the cell's denominator). */
  readyTotal: number;
  /** DONE-NOOP retirements this pass recorded (context only). */
  doneNoop: number;
  /** Sum of unknownLaunches across ready decisions — launches with no resolved verdict in the window. */
  unknownLaunches: number;
  /** Per-reason tallies across ready decisions, largest first. */
  reasonTallies: Array<{ reason: string; jobs: number }>;
  /** Up to MAX_EXAMPLES example job ids. */
  examples: string[];
}

/**
 * Pure: emit-worthy cells. The unknown-evidence cell needs both bars —
 * enough distinct jobs and a dominant share of the ready set; the
 * unresolved-outcome cell needs its own distinct-job bar. Sorted by
 * kind for a deterministic order.
 */
export function rankingCells(snapshot: RankingSnapshot): RankingCell[] {
  const ready = snapshot.decisions.filter((d) => d.outcome === 'ready');
  const readyJobs = new Set(ready.map((d) => d.job));
  if (readyJobs.size === 0) return [];
  const tallies = new Map<string, number>();
  for (const d of ready) tallies.set(d.reason, (tallies.get(d.reason) ?? 0) + 1);
  const reasonTallies = [...tallies.entries()]
    .map(([reason, jobs]) => ({ reason, jobs }))
    .sort((a, b) => b.jobs - a.jobs || a.reason.localeCompare(b.reason))
    .slice(0, MAX_REASON_BUCKETS);
  const doneNoop = snapshot.decisions.length - ready.length;
  const unknownLaunches = ready.reduce((sum, d) => sum + d.unknownLaunches, 0);
  const cells: RankingCell[] = [];

  const unknownJobs = new Set(ready.filter((d) => UNKNOWN_REASONS.has(d.reason)).map((d) => d.job));
  if (unknownJobs.size >= RANKING_UNKNOWN_MIN_JOBS &&
      unknownJobs.size / readyJobs.size >= RANKING_UNKNOWN_MIN_SHARE) {
    cells.push({
      kind: 'unknown-evidence',
      jobs: unknownJobs.size,
      readyTotal: readyJobs.size,
      doneNoop,
      unknownLaunches,
      reasonTallies,
      examples: [...unknownJobs].slice(0, MAX_EXAMPLES),
    });
  }

  const unresolvedJobs = new Set(ready.filter((d) => d.reason === 'unknown_outcomes').map((d) => d.job));
  if (unresolvedJobs.size >= RANKING_UNRESOLVED_MIN_JOBS) {
    cells.push({
      kind: 'unresolved-outcomes',
      jobs: unresolvedJobs.size,
      readyTotal: readyJobs.size,
      doneNoop,
      unknownLaunches,
      reasonTallies,
      examples: [...unresolvedJobs].slice(0, MAX_EXAMPLES),
    });
  }
  return cells.sort((a, b) => a.kind.localeCompare(b.kind));
}

const EVIDENCE = 'The evidence is queue/ranking.json under the fleet runs directory (~/.ashlr-runs or $ASHLR_RUNS_DIR): the dispatcher\'s own admission-ranking snapshot — one {job, mergeRate, sampledLaunches, unknownLaunches, score, reason, outcome} decision per ready.tsv candidate, rewritten atomically on every candidate pass by the pinned dispatchd (contrib/mac/dispatchd.py, the reviewed source candidate) calling launch_precheck.admission_rank/admission_history (contrib/mac/launch_precheck.py, equally pinned). The 24h yield-group join resolves each (job-prefix, tier, lane) cohort\'s launches in metrics/jobs.jsonl to merge outcomes; the reason records which evidence the score rests on.';

function cellPrompt(cell: RankingCell, snapshot: RankingSnapshot): string {
  const tallies = cell.reasonTallies.map((t) => `'${t.reason}' ×${t.jobs}`).join(', ');
  const examples = cell.examples.length === 0 ? '' : ` Example job ids: ${cell.examples.join(', ')}.`;
  const noop = cell.doneNoop > 0 ? ` The same pass also retired ${cell.doneNoop} candidate${cell.doneNoop === 1 ? '' : 's'} as DONE-NOOP (already-merged or terminal-target) — each wrote its own jobs.jsonl outcome row, so they are context here, not this cell's evidence.` : '';
  const unres = cell.unknownLaunches > 0
    ? ` Across the ready set the ranker counted ${cell.unknownLaunches} sampled launch${cell.unknownLaunches === 1 ? '' : 'es'} with no resolved verdict inside the 24h window.`
    : '';
  const snapshotNote = ` The file records only the newest pass's candidate set — a snapshot, not a journal: jobs absent from it either launched, left ready.tsv, or the pass has not run since, and the feed cannot tell which. It was stamped ${iso(snapshot.atMs)}${snapshot.malformed > 0 ? `; ${snapshot.malformed} entr${snapshot.malformed === 1 ? 'y' : 'ies'} failed the writer's contract and ${snapshot.malformed === 1 ? 'was' : 'were'} skipped` : ''}.`;
  const scope = cell.kind === 'unknown-evidence'
    ? `${cell.jobs} of ${cell.readyTotal} ready candidates carry an unknown-evidence reason — 'unknown_sample' (the job's prefix/tier/lane cohort has no launches inside the 24h window, so the merge-rate prior never engages and the ranker scores it an optimistic 1.0) or 'unknown_outcomes' (the cohort launched but nothing resolved, flooring the score at 0.1) — at least half the ready set and ${RANKING_UNKNOWN_MIN_JOBS} or more distinct jobs.`
    : `${cell.jobs} ready candidates sit at 'unknown_outcomes' — their (job-prefix, tier, lane) cohorts recorded launches inside the 24h window but zero resolved merge outcomes, so the ranker floors each at score 0.1 and the queue orders them behind every scored job.`;
  const hunt = cell.kind === 'unknown-evidence'
    ? 'Find which side owns the blindness before changing anything: is the cohort key fragmenting — job prefixes, tiers or lanes splitting so finely that no cohort ever accumulates repeat launches inside 24h (the ranker then never learns and every new family looks maximally promising)? Is the fleet minting novel or duplicate work faster than cohorts mature — queue producers, recut prompts, backlog-discovered items re-minting the same families under new ids? Or is metrics/jobs.jsonl outcome resolution itself starving — launches finishing without MERGED/CLOSED/empty verdicts landing, so even busy cohorts read unknown? Check the example job ids\' specs and their families\' recent jobs.jsonl rows; the cohort math and the jobs-ledger read live in the pinned contrib/mac/launch_precheck.py, so a ranker-contract drift is a Security re-pin finding to name, never something to weaken from a session.'
    : 'Find which side owns the stall before changing anything: pick the example job ids and trace their cohorts\' launches in metrics/jobs.jsonl — are the launches still in flight (a young fleet legitimately reads unknown), dying without a finish or outcome row (a launch or outcome-capture gap the sibling lost-launch, stuck-job and outcome feeds may already own), or resolving under cohort keys that never match (repo prefix, tier or lane drift between the launch row and the candidate row)? If the launches are merely young, the cell is transient — report no-change and name the evidence; if the outcome pipeline is the gap, the fix lives in whatever this repository owns that writes or preserves those rows.';
  return [
    `Phantom's admission ranker cannot score most of the ready queue — the self-improvement work this backlog exists for.`,
    '',
    `${scope}${examples}`,
    '',
    EVIDENCE,
    '',
    `Ready-decision reason tallies inside the snapshot: ${tallies}.${unres}${noop}${snapshotNote}`,
    '',
    hunt,
    '',
    'If the newest ranking now shows the ready set scoring on observed merge rates — the window rolled forward, the cohorts matured, or the evidence pipeline recovered — or a dispatcher revision replaced the writer, report no-change and name the evidence.',
  ].join('\n');
}

function cellTitle(cell: RankingCell): string {
  const base = cell.kind === 'unknown-evidence'
    ? `Admission ranking cannot score ${cell.jobs} of ${cell.readyTotal} ready jobs`
    : `Admission ranking floors ${cell.jobs} ready jobs on unresolved launch outcomes`;
  return base.slice(0, MAX_TITLE_CHARS);
}

function cellId(cell: RankingCell): string {
  return `fleet-admission-ranking-${createHash('sha256').update(`admission-ranking:${cell.kind}`).digest('hex').slice(0, 16)}`;
}

/**
 * Backlog items for the dispatcher's recorded admission-evidence
 * starvation. Total: any read or parse failure yields no items rather
 * than throwing into discovery.
 */
export async function admissionRankingBacklogItems(opts: RankingItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const home = opts.homeDir ?? homedir();
    // Same precedence the sibling fleet-evidence feeds apply: explicit
    // dir, then a non-empty ASHLR_RUNS_DIR, then ~/.ashlr-runs.
    const envRuns = process.env['ASHLR_RUNS_DIR']?.trim();
    const runsDir = opts.runsDir ?? (envRuns !== undefined && envRuns !== '' ? envRuns : join(home, '.ashlr-runs'));
    const rankingPath = opts.rankingPath ?? join(runsDir, RANKING_RELATIVE);
    const nowMs = (opts.now ?? new Date()).getTime();

    const read = await readLedgerFile(rankingPath, RANKING_MAX_BYTES);
    if (read.state !== 'read') return [];
    const snapshot = parseRankingDocument(read.text);
    if (snapshot === null) return [];
    // Freshness: the stamp is rewritten on every candidate pass, so only
    // a stamp inside the bound is live evidence; older means the pass
    // itself has not run (paused, gated or dead — the sibling feeds'
    // evidence), and future is off-contract.
    if (snapshot.atMs > nowMs || nowMs - snapshot.atMs > RANKING_FRESH_MS) return [];

    const cells = rankingCells(snapshot);
    return cells.map((cell) => ({
      id: cellId(cell),
      title: cellTitle(cell),
      prompt: cellPrompt(cell, snapshot),
      area: 'admission-ranking',
      priority: 3,
      ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
    }));
  } catch {
    return [];
  }
}
