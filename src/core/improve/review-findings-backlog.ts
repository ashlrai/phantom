/**
 * Router-outcome review_findings capture → self-improvement backlog items.
 *
 * `router.outcome.v1` (src/core/router/outcomes.ts, read by
 * `phm router outcomes` and folded into `phm fleet router-weights`'s
 * router.weight-proposals.v1 evidence block) carries a per-job
 * `review_findings` field — {fixed, rejected, ignored} counts the
 * jobs-ledger rows are contracted to record so outcome-driven router
 * tuning can weigh review quality beside merge rate, CI first pass,
 * cost and wall time. The whole read side is built: the fold validates
 * the payload shape, binds counts to the job's standing PR under the
 * same contested-PR rules every side-ledger join follows, orders
 * timestamped counts by receipt time, the weight report tallies
 * `review_findings_known` per (work_class, lane) group, the eval
 * dataset passes the field through, and the CLI renders it.
 *
 * The write side is not: no jobs.jsonl producer anywhere in the tree —
 * contrib/mac/dispatchd.py's finish/launch/outcome rows, the
 * metrics-outcomes reconciler, the session-pool and node-runner
 * writers — emits a `review_findings` payload, so every retained row
 * folds to null and `review_findings_known` is permanently 0. The
 * review-findings outcome signal the weight math and docs name is
 * captured by nobody: a designed evidence channel that has never
 * carried a row. Until now the only place that showed was a
 * `review_findings=...(0)` suffix inside `phm fleet router-weights`,
 * a report someone had to run and read — never work.
 *
 * reviewFindingsBacklogItems carries the same bounded read into
 * discoverBacklog: when the retained jobs-ledger window resolves a
 * material cohort of merge verdicts and not one outcome joined a
 * review_findings payload, the channel is uncaptured and becomes a
 * priority-3 item — either a real producer is missing (wire per-job
 * review dispositions at an evidence source that exists) or the
 * channel should be retired from the reader contract and docs.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. readRouterOutcomes applies its own bounded no-follow
 *    tails to jobs.jsonl and every joined ledger; a second bounded
 *    readLedgerTail over the same jobs.jsonl counts rows carrying a
 *    review_findings payload so the item can tell "no producer" from
 *    "producer rows the fold rejects". Nothing is written and no
 *    network is touched. A missing, unreadable or oversized jobs
 *    ledger yields no items; a truncated tail is stated as a lower
 *    bound in the prompt.
 *  - Absence is measured, never inferred. The emit bar is the fold's
 *    own evidence floor: at least REVIEW_FINDINGS_MIN_RESOLVED jobs
 *    with a resolved merge verdict (merged true or false — review
 *    findings bind to the standing PR of either) inside the retained
 *    window, and zero outcomes carrying review_findings. Below the
 *    floor the cohort is too small to call the channel dead — a quiet
 *    install or a fresh ledger emits nothing.
 *  - Row-level detail sharpens, never gates. payloadRows counts
 *    retained ledger rows carrying a review_findings object and
 *    validRows the subset whose fixed/rejected/ignored are all
 *    non-negative safe integers — the fold's own payload contract.
 *    payloadRows 0 means no retained row even attempts the field;
 *    payloadRows > joinedFindings means producer rows exist but none
 *    survived validation or PR binding. Either way the channel is
 *    uncaptured; the prompt names which state the evidence shows.
 *    A failed row scan degrades to outcome-level evidence only —
 *    never a guessed row count.
 *  - Fleet machinery only: the outcome ledger describes this install's
 *    dispatch machinery and the channel's consumers are this
 *    repository's routing code, so items emit only when the backlog
 *    target's repository name is 'phantom' — the same last-segment
 *    rule the sibling fleet-evidence sources apply.
 *  - Dedup is downstream. The item id hashes the channel identity —
 *    never counts, ledgers or timestamps — so a refresh re-derives the
 *    same id while the channel stays uncaptured, and a producer that
 *    starts landing joined findings simply stops re-adding.
 *  - Every emitted prompt keeps the evidence framing and the
 *    no-change escape: counts are quoted only as recorded, the
 *    bounded window is named, and the brief names the reproduction
 *    commands plus the honest alternatives (build the producer at a
 *    real evidence source, or retire the channel).
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import {
  isLedgerRecord,
  nonNegativeSafeInt,
  parseJsonObjectLine,
  readLedgerTail,
  readRouterOutcomes,
  ROUTER_OUTCOME_LEDGER_LIMIT,
  ROUTER_OUTCOME_LEDGER_RELATIVE,
  type RouterOutcomeEvidenceRow,
  type RouterOutcomeRead,
} from '../router/outcomes.js';

/**
 * Resolved-verdict cohort floor: the same 20-known-outcomes evidence
 * bar the weight proposals apply per group. Below it a quiet window
 * cannot distinguish "channel dead" from "channel rarely needed".
 */
export const REVIEW_FINDINGS_MIN_RESOLVED = 20;
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** The fleet's own repository label: outcome evidence is this install's machinery, never another target's. */
const FLEET_REPO_NAME = 'phantom';

export interface ReviewFindingsItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Runs dir holding metrics/jobs.jsonl; $ASHLR_RUNS_DIR wins when absolute, else ~/.ashlr-runs. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** ASHLR home root override for the ashlarDir-rooted joins (tests). */
  ashlarDir?: string;
  /** Authority-ledger evidence override forwarded to readRouterOutcomes (tests). */
  authorityEvidence?: readonly RouterOutcomeEvidenceRow[] | null;
}

/** The repository name the fleet machinery records: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

/** Row-level scan of the same bounded jobs tail: how many retained rows carry the field, and how many carry it contract-shaped. */
export interface ReviewFindingsRowScan {
  /** Retained ledger rows carrying a review_findings object payload. */
  payloadRows: number;
  /** Payload rows whose fixed/rejected/ignored are all non-negative safe integers — the fold's own contract. */
  validRows: number;
  /** True when the bounded tail cut older rows — every count is a lower bound. */
  truncated: boolean;
}

/**
 * Count retained jobs-ledger rows carrying a `review_findings` payload.
 * Mirrors the fold's own payload check (outcomes.ts reads the field only
 * when it is a non-array object whose fixed/rejected/ignored all resolve
 * through nonNegativeSafeInt) so the scan distinguishes "no producer"
 * from "producer rows the fold rejects". Total — a failed read returns
 * null, never a guessed zero.
 */
export async function scanReviewFindingsRows(
  runsDir: string,
  limit: number = ROUTER_OUTCOME_LEDGER_LIMIT,
): Promise<ReviewFindingsRowScan | null> {
  const read = await readLedgerTail(join(runsDir, ROUTER_OUTCOME_LEDGER_RELATIVE), limit);
  if (read.state !== 'read') return null;
  let payloadRows = 0;
  let validRows = 0;
  for (const line of read.text.split('\n')) {
    if (!line.trim()) continue;
    const row = parseJsonObjectLine(line);
    if (row === null) continue;
    const payload = row['review_findings'];
    if (!isLedgerRecord(payload)) continue;
    payloadRows += 1;
    const fixed = nonNegativeSafeInt(payload['fixed']);
    const rejected = nonNegativeSafeInt(payload['rejected']);
    const ignored = nonNegativeSafeInt(payload['ignored']);
    if (fixed !== null && rejected !== null && ignored !== null) validRows += 1;
  }
  return { payloadRows, validRows, truncated: read.truncated };
}

const NO_CHANGE = 'If the channel has since gained a producer (review_findings rows now join — check `phm router outcomes --json`), this checkout is not the fleet install the ledger describes, fleet PRs legitimately never carry per-finding review dispositions (the channel may need retiring from the reader contract and docs instead of producing), or the resolved-verdict cohort was a one-off quiet window — report no-change and name the evidence.';

function coverageText(read: RouterOutcomeRead, scan: ReviewFindingsRowScan | null): string {
  const parts: string[] = [];
  if (read.truncated) {
    parts.push('the jobs-ledger read is a bounded newest-bytes tail, so every count here is a lower bound — older rows may carry evidence outside the retained window');
  }
  if (scan === null) {
    parts.push('the row-level payload scan of the same jobs tail was unavailable, so only outcome-level join coverage is quoted');
  } else {
    if (scan.payloadRows === 0) {
      parts.push('not one retained jobs-ledger row carries a review_findings payload — no producer writes the field at all');
    } else if (scan.validRows === 0) {
      parts.push(`${scan.payloadRows} retained row(s) carry a review_findings payload but none is contract-shaped ({fixed, rejected, ignored} non-negative safe integers) — producer rows exist and every one fails the fold's validation`);
    } else {
      parts.push(`${scan.validRows} retained row(s) carry a contract-shaped review_findings payload yet none joined an outcome — the rows fail the fold's job-identity, standing-PR or verdict-time rules`);
    }
    if (scan.truncated) parts.push('the row scan covers only the retained tail, so older payload rows may exist beyond the window');
  }
  return parts.length === 0 ? '' : ` Coverage: ${parts.join('; ')}.`;
}

function reviewFindingsPrompt(resolved: number, read: RouterOutcomeRead, scan: ReviewFindingsRowScan | null): string {
  return [
    `Phantom's router outcome fold resolves ${resolved} job(s) with a recorded merge verdict (merged true or false) inside the retained jobs-ledger window, and not one carries review_findings — the per-job {fixed, rejected, ignored} review-disposition counts router.outcome.v1 was designed to record. The channel is uncaptured: review_findings_known is 0 for every (work_class, lane) group in \`phm fleet router-weights\`, so the weight evidence block, the eval dataset pass-through and the \`phm router outcomes\` field all read a signal nobody writes.`,
    '',
    `Each router.outcome.v1 record is folded from metrics/jobs.jsonl rows by src/core/router/outcomes.ts: a row's review_findings object joins only when fixed/rejected/ignored are all non-negative safe integers and the count binds to the job's standing PR under the contested-claim rules — legacy job-only counts stand only with no PR claim or one uncontested claim. The weight report tallies the joined coverage as review_findings_known per group (src/core/router/weight-proposals.ts); the eval dataset (src/core/eval/router-dataset.ts) and the CLI render the field verbatim.`,
    '',
    `Reproduce read-only: \`phm router outcomes --json\` shows review_findings:null on every outcome and \`phm fleet router-weights --json\` shows review_findings_known=0 on every proposal group.${coverageText(read, scan)}`,
    '',
    `Find which side owns the gap: whether any jobs.jsonl producer was ever meant to write the field — the finish/outcome rows in contrib/mac/dispatchd.py (pinned ops machinery: name drift, do not edit live), the metrics-outcomes reconciler, the session-pool/node-runner/batch writers under src/ — and whether a real evidence source exists for per-job review dispositions (PR review comments classified fixed/rejected/ignored across pushes, a review journal, or the cross-review/Devin-review records already journaled). If the evidence source is real, the work is a bounded producer plus the row contract docs name; if fleet PRs legitimately never carry per-finding dispositions, the honest fix is retiring the channel from the reader contract, weight tallies, eval pass-through and docs/ROUTING.md rather than fabricating counts. Run the affected suite. ${NO_CHANGE}`,
  ].join('\n');
}

function reviewFindingsItem(repo: string, prompt: string): CloudBacklogItem {
  const id = `fleet-review-findings-${createHash('sha256').update(`review-findings:${repo.trim().toLowerCase()}`).digest('hex').slice(0, 16)}`;
  return {
    id,
    title: 'Router outcomes: review_findings channel captured no evidence across the resolved-verdict cohort'.slice(0, MAX_TITLE_CHARS),
    prompt,
    area: 'router-outcomes',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for the uncaptured review_findings channel. Total: any
 * read or fold failure yields no items rather than throwing into
 * discovery. At most one item — the channel is a single cell.
 */
export async function reviewFindingsBacklogItems(opts: ReviewFindingsItemsOptions): Promise<CloudBacklogItem[]> {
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
    // an unknown outcome set, and unknown never becomes evidence.
    if (read.state !== 'read') return [];
    const resolved = read.outcomes.filter((o) => o.merged !== null).length;
    if (resolved < REVIEW_FINDINGS_MIN_RESOLVED) return [];
    const joined = read.outcomes.filter((o) => o.review_findings !== null).length;
    if (joined > 0) return [];
    const scan = await scanReviewFindingsRows(runsDir).catch(() => null);
    return [reviewFindingsItem(repo, reviewFindingsPrompt(resolved, read, scan))];
  } catch {
    return [];
  }
}
