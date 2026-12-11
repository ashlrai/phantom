/**
 * Merge-queue same-head check recoveries → self-improvement backlog items.
 *
 * WHY THIS FEED. The merge-queue loop (src/core/drive/merge-queue-loop.ts)
 * journals every sampled check-rollup change to
 * <runs>/metrics/merge-events.jsonl: `check_observed` rows carry the
 * rollup's conclusion (success/failure/pending) and every event carries
 * the PR's head_sha, and the once-per-PR `checks_passed` boundary fires
 * when the rollup reads all-green. A `check_observed` failure later
 * followed by a success observation — or a `checks_passed` boundary —
 * on the SAME head_sha means the check rollup went red then green on
 * one commit with no new push: the checks were retried or re-run and
 * recovered. That is flake-shaped evidence at the rollup level.
 *
 * Nothing folded it. foldMergeEvents (src/core/router/outcomes.ts)
 * collapses the ledger into per-PR counts for the outcome join;
 * foldMergeEventsCiFirstPass reduces it to a binary first-pass verdict;
 * visit-sync uses the observations for stage timing; and
 * src/core/fleet/ci-flakes.ts — the recurring-flake detector — reads
 * ONLY ci-reruns/journal.jsonl, the fleet's own `gh run rerun`
 * attempts, which name a test id. A check that flakes and recovers
 * through a GitHub-side retry, a manual rerun, or rollup-level
 * nondeterminism (a required check whose result depends on timing,
 * ordering or shared state rather than on one named test) leaves no
 * rerun-journal row at all — the instability is real but invisible to
 * every existing reader. checkFlapBacklogItems carries the
 * same-head recovery fold into discoverBacklog, so `phm improve
 * discover` and the scheduler's autoDiscover queue it like every
 * sibling evidence feed.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. The ledger is read once through readLedgerTail's
 *    bounded no-follow tail at CHECK_FLAP_TAIL_BYTES; nothing is
 *    written and no network is touched. A missing or unreadable file
 *    yields no items — never a guessed tally.
 *  - Rows count only under the writer's contract. A `check_observed`
 *    row parses only with the owner/name repo pattern, a safe-integer
 *    PR number, a parseable `at`, a conclusion in the writer's
 *    success/failure/pending vocabulary, a boolean-or-absent
 *    `required`, and a 40-64 hex head_sha — the per-head sequence is
 *    the whole evidence, so a row without one is off-contract for this
 *    fold. A `checks_passed` row needs the same identity fields. Other
 *    event types are valid ledger rows this fold does not read and are
 *    skipped, not counted invalid; unparseable JSON and
 *    contract-failing rows of the two read types are counted, never
 *    guessed.
 *  - Exact-duplicate receipts count once. Two rows identical on every
 *    field this fold reads (repo, pr, type, at, head_sha, conclusion)
 *    are the same sampled observation — the writer emits one row per
 *    rollup change per cycle, so a byte-identical repeat is a
 *    duplicated receipt, not a second flap.
 *  - Same-head only. A flap requires a recorded failure observation
 *    followed by a green observation (a success `check_observed` or a
 *    `checks_passed` boundary) at a later `at` on the SAME head_sha.
 *    A failure followed only by a new head is ordinary push-driven CI,
 *    not recovery; a green with no preceding failure on that head is
 *    the healthy path. Rows outside the window or past the
 *    future-skew bound never fold.
 *  - Recurring means across PRs and days. The cell emits only when
 *    in-window flaps reach CHECK_FLAP_MIN_FLAPS across
 *    CHECK_FLAP_MIN_PRS distinct pull requests and
 *    CHECK_FLAP_MIN_DAYS distinct UTC days — one stubborn PR or one
 *    bad day is not a pattern, the same bars the sibling
 *    review-signal feed applies.
 *  - Repo attribution is exact owner/name, case-insensitive: rows fold
 *    only for the discovery target's repository — another repo's merge
 *    queue evidence is that repo's backlog, not this one's (the
 *    devin-review-signal convention; the merge queue covers the seven
 *    approved GS_REPOS, so per-repo cells are attributable).
 *  - Truncation is stated, never hidden: when the bounded tail cut
 *    older bytes the counts are a lower bound and the prompt says so.
 *  - Dedup is downstream. The item id hashes the repo identity (never
 *    the counts or timestamps), so a refresh re-derives the same id
 *    and appendUserBacklogItems adds only what is new; a repo whose
 *    checks stop flapping simply stops re-adding.
 *  - Every emitted prompt keeps the evidence framing: counts are
 *    quoted only as recorded, example PR references are bounded, the
 *    prompt names what this evidence cannot see (no per-check names —
 *    the ledger records rollup conclusions only), and the brief
 *    carries the usual no-change escape.
 */
import { createHash } from 'node:crypto';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { defaultRouterRunsDir, readLedgerTail } from '../router/outcomes.js';

/** Items one call may emit; the cell space is one per repository. */
export const CHECK_FLAP_BACKLOG_MAX_ITEMS = 8;
const CHECK_FLAP_ITEM_HARD_MAX = 25;
/** Evidence window: seven days, the sibling fleet-evidence convention. */
export const CHECK_FLAP_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
/** Future-skew allowance on record timestamps, the sibling folds' clock-drift tolerance. */
const CHECK_FLAP_FUTURE_SKEW_MS = 60_000;
/** Same-head recoveries a repository needs inside the window before they count as recurring. */
export const CHECK_FLAP_MIN_FLAPS = 3;
/** Distinct UTC days those recoveries must span — recurring means recorded across days. */
export const CHECK_FLAP_MIN_DAYS = 2;
/** Distinct pull requests those recoveries must name — one stubborn PR is not a pattern. */
export const CHECK_FLAP_MIN_PRS = 2;
/** merge-events.jsonl retained window — the sibling merge-latency folds' bound. */
export const CHECK_FLAP_TAIL_BYTES = 4 * 1024 * 1024;
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** Example PR references quoted inside the one prompt. */
const MAX_EXAMPLES = 3;
/** Ledger path named inside item prompts, relative to the runs dir. */
const MERGE_EVENTS_LEDGER_RELATIVE = join('metrics', 'merge-events.jsonl');

const REPO_LABEL = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const HEAD_SHA = /^[a-fA-F0-9]{40,64}$/;
const CONCLUSIONS = new Set(['success', 'failure', 'pending']);
/** The two event types this fold reads; every other ledger type is skipped, not invalid. */
const READ_TYPES = new Set(['check_observed', 'checks_passed']);

export interface CheckFlapCell {
  repo: string;
  repoKey: string;
  /** Distinct (PR, head) pairs that flapped inside the window. */
  flaps: number;
  /** Distinct pull request numbers among the flaps. */
  prs: Set<number>;
  /** Distinct UTC days of the recovery observations. */
  days: Set<string>;
  /** Example `repo#number` references — the most recent flapping PRs. */
  examples: string[];
  /** Recorded check_observed failure rows for the repo inside the window. */
  failures: number;
  /** Recorded check_observed rows of any conclusion for the repo inside the window. */
  observations: number;
  firstMs: number | null;
  lastMs: number | null;
}

export interface CheckFlapFold {
  /** In-window contract rows for the two read types across all repositories. */
  rows: number;
  /** Non-blank lines that were not JSON or failed the read types' contract. */
  invalidRows: number;
  /** Parsed rows outside the window or past the future-skew bound. */
  outsideWindow: number;
  /** Per-repository cells keyed by lowercased owner/name. */
  cells: Map<string, CheckFlapCell>;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const utcDayOf = (atMs: number): string => new Date(atMs).toISOString().slice(0, 10);

interface SeqObs { atMs: number; kind: 'failure' | 'green' }

/**
 * Pure: parse merge-events.jsonl text into per-(PR, head) observation
 * sequences plus the invalid/outside-window tallies. `nowMs` anchors
 * the window; rows stamped past nowMs + CHECK_FLAP_FUTURE_SKEW_MS or
 * before nowMs - windowMs never fold.
 */
export function foldCheckFlapRows(
  text: string,
  opts: { nowMs?: number; windowMs?: number } = {},
): CheckFlapFold {
  const nowMs = opts.nowMs ?? Date.now();
  const windowMs = opts.windowMs ?? CHECK_FLAP_WINDOW_MS;
  const fold: CheckFlapFold = { rows: 0, invalidRows: 0, outsideWindow: 0, cells: new Map() };
  // repo#pr@head -> ordered observations (append order is journal order;
  // `at` sorts ties so a same-instant duplicate cannot invent ordering).
  const sequences = new Map<string, { repo: string; repoKey: string; pr: number; obs: SeqObs[] }>();
  const seenReceipts = new Set<string>();
  const failureByRepo = new Map<string, number>();
  const obsByRepo = new Map<string, number>();

  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    let value: unknown;
    try {
      value = JSON.parse(trimmed);
    } catch {
      fold.invalidRows += 1;
      continue;
    }
    if (!isRecord(value)) { fold.invalidRows += 1; continue; }
    const type = value['type'];
    if (typeof type !== 'string' || !READ_TYPES.has(type)) continue;
    const repo = value['repo'];
    const pr = value['pr'];
    const headSha = value['head_sha'];
    const at = value['at'];
    const atMs = typeof at === 'string' ? Date.parse(at) : NaN;
    const conclusion = value['conclusion'];
    const required = value['required'];
    const offContract =
      typeof repo !== 'string' || !REPO_LABEL.test(repo) ||
      typeof pr !== 'number' || !Number.isSafeInteger(pr) || pr < 1 ||
      typeof headSha !== 'string' || !HEAD_SHA.test(headSha) ||
      !Number.isFinite(atMs) ||
      (type === 'check_observed' &&
        (typeof conclusion !== 'string' || !CONCLUSIONS.has(conclusion) ||
          (required !== undefined && typeof required !== 'boolean')));
    if (offContract) { fold.invalidRows += 1; continue; }
    // Exact-duplicate receipts are the same sampled observation.
    const receipt = JSON.stringify([repo.toLowerCase(), pr, type, at, headSha.toLowerCase(), conclusion ?? '']);
    if (seenReceipts.has(receipt)) continue;
    seenReceipts.add(receipt);
    if (atMs < nowMs - windowMs || atMs > nowMs + CHECK_FLAP_FUTURE_SKEW_MS) {
      fold.outsideWindow += 1;
      continue;
    }
    fold.rows += 1;
    const repoKey = (repo as string).toLowerCase();
    const kind: SeqObs['kind'] | null =
      type === 'checks_passed' ? 'green'
      : conclusion === 'failure' ? 'failure'
      : conclusion === 'success' ? 'green'
      : null; // 'pending' is context only — it can neither fail nor recover a head.
    if (type === 'check_observed') {
      obsByRepo.set(repoKey, (obsByRepo.get(repoKey) ?? 0) + 1);
      if (conclusion === 'failure') {
        failureByRepo.set(repoKey, (failureByRepo.get(repoKey) ?? 0) + 1);
      }
    }
    if (kind === null) continue;
    const key = `${repoKey}#${pr}@${(headSha as string).toLowerCase()}`;
    const seq = sequences.get(key) ?? {
      repo: repo as string, repoKey, pr: pr as number, obs: [],
    };
    seq.obs.push({ atMs, kind });
    sequences.set(key, seq);
  }

  // A head flaps when a failure observation precedes a green one on the
  // same commit — the rollup went red then recovered without a new push.
  interface HeadFlap { repo: string; repoKey: string; pr: number; recoveredAtMs: number }
  const headFolds: HeadFlap[] = [];
  for (const seq of sequences.values()) {
    const ordered = [...seq.obs].sort((a, b) => a.atMs - b.atMs);
    let sawFailure = false;
    let recoveredAtMs: number | null = null;
    for (const o of ordered) {
      if (o.kind === 'failure') sawFailure = true;
      else if (sawFailure && recoveredAtMs === null) recoveredAtMs = o.atMs;
    }
    if (recoveredAtMs !== null) {
      headFolds.push({ repo: seq.repo, repoKey: seq.repoKey, pr: seq.pr, recoveredAtMs });
    }
  }
  headFolds.sort((a, b) => b.recoveredAtMs - a.recoveredAtMs);

  const byRepo = new Map<string, CheckFlapCell>();
  for (const h of headFolds) {
    let cell = byRepo.get(h.repoKey);
    if (cell === undefined) {
      cell = {
        repo: h.repo, repoKey: h.repoKey, flaps: 0, prs: new Set(), days: new Set(),
        examples: [], failures: failureByRepo.get(h.repoKey) ?? 0,
        observations: obsByRepo.get(h.repoKey) ?? 0,
        firstMs: null, lastMs: null,
      };
      byRepo.set(h.repoKey, cell);
    }
    cell.flaps += 1;
    cell.prs.add(h.pr);
    cell.days.add(utcDayOf(h.recoveredAtMs));
    const ref = `${h.repo}#${h.pr}`;
    if (!cell.examples.includes(ref) && cell.examples.length < MAX_EXAMPLES) cell.examples.push(ref);
    cell.firstMs = cell.firstMs === null ? h.recoveredAtMs : Math.min(cell.firstMs, h.recoveredAtMs);
    cell.lastMs = cell.lastMs === null ? h.recoveredAtMs : Math.max(cell.lastMs, h.recoveredAtMs);
  }
  // Only flapping repos get a cell: a repo whose checks never recovered
  // on a head has no flap evidence to emit, and the recurring bars
  // decide emission from the cell alone.
  fold.cells = byRepo;
  return fold;
}

/** The recurring bars one repository's cell must clear before it emits. */
export function checkFlapRecurring(cell: CheckFlapCell): boolean {
  return cell.flaps >= CHECK_FLAP_MIN_FLAPS &&
    cell.prs.size >= CHECK_FLAP_MIN_PRS &&
    cell.days.size >= CHECK_FLAP_MIN_DAYS;
}

const EVIDENCE = `The evidence is ${MERGE_EVENTS_LEDGER_RELATIVE} under the fleet runs directory (~/.ashlr-runs or $ASHLR_RUNS_DIR) — the merge queue's own event journal src/core/drive/merge-queue-loop.ts writes one sampled row per rollup change per cycle: check_observed rows carry the statusCheckRollup conclusion (success/failure/pending) and every event carries the PR's head_sha, and the once-per-PR checks_passed boundary fires when the rollup reads all-green. A failure observation later followed by a success observation or a checks_passed boundary on the SAME head_sha means the check rollup went red then green on one commit with no new push — the checks were retried or re-run and recovered. foldCheckFlapRows (src/core/improve/check-flap-backlog.ts) sequences those observations per (repo, PR, head) inside a bounded tail and counts a flap only when the recovery lands inside the window; the recurring bars are ${CHECK_FLAP_MIN_FLAPS} flaps across ${CHECK_FLAP_MIN_PRS} distinct PRs and ${CHECK_FLAP_MIN_DAYS} distinct UTC days.`;

const NO_CHANGE = 'If the checks have since stabilized — the same heads no longer record a failure-then-green sequence, the flapping check was fixed or quarantined, or the window no longer reproduces — or investigating needs an owner decision this session cannot make, report no-change and name the evidence.';

function daysText(days: Set<string>): string {
  return [...days].sort().join(', ');
}

function boundNote(truncated: boolean): string {
  return truncated
    ? ' The merge-events ledger was read through a bounded tail, so these counts cover only the retained window — a lower bound, not the full history.'
    : '';
}

function flapPrompt(cell: CheckFlapCell, truncated: boolean): string {
  const examples = cell.examples.length === 0 ? '' : ` Example pull requests: ${cell.examples.join(', ')}.`;
  return [
    `Phantom's merge-queue event journal keeps recording check rollups that go red then green on the SAME commit — ${cell.flaps} same-head recovery(s) across ${cell.prs.size} distinct pull request(s) and ${cell.days.size} UTC day(s) (${daysText(cell.days)}) in this repository, the self-improvement work this backlog exists for.`,
    '',
    `Each flap is one (PR, head_sha) pair whose check_observed rows recorded a 'failure' conclusion later followed by a 'success' conclusion or a checks_passed boundary at a later timestamp on that same head — the rollup recovered without a new push, so the checks were retried or re-run and passed. The repo recorded ${cell.failures} check_observed failure row(s) across ${cell.observations} observation(s) in the window.${examples}`,
    '',
    EVIDENCE,
    '',
    `This evidence is rollup-level: the ledger records statusCheckRollup conclusions, never per-check names, so it cannot say WHICH check flapped — that is exactly the gap src/core/fleet/ci-flakes.ts leaves (it reads only ci-reruns/journal.jsonl, the fleet's own rerun attempts, which name a test id; a check recovering through a GitHub-side retry, a manual rerun, or rollup-level nondeterminism leaves no rerun row). Find which check is nondeterministic: for each example PR read the check runs on the flapping head (gh pr checks <n> --repo ${cell.repoKey}, or the commit's check-runs API) and look for a check whose conclusion changed without a new commit — timing, ordering, shared state, ports or temp paths are the usual causes. If the flapping check is a test, check whether a recurring-flake stabilization row (RQ-CIFLAKE-*) already owns it before filing new work; if it is a gate or workflow definition, fix the nondeterminism in this repository. Never weaken an assertion, delete coverage, or edit Security GATES v3 files.`,
    '',
    `Fix what lives here — the nondeterministic check, its fixture isolation, or the gate that re-runs it.${NO_CHANGE}`,
    '',
    boundNote(truncated),
  ].join('\n');
}

function checkFlapItem(cell: CheckFlapCell, repo: string, truncated: boolean): CloudBacklogItem {
  const id = `check-flap-${createHash('sha256').update(`check-flap:${cell.repoKey}`).digest('hex').slice(0, 16)}`;
  const title = `Merge-queue checks keep recovering on the same commit in ${cell.repoKey}`.slice(0, MAX_TITLE_CHARS);
  return {
    id,
    title,
    prompt: flapPrompt(cell, truncated),
    area: 'check-flap',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

export interface CheckFlapItemsOptions {
  /** Backlog target in owner/name form; the fold keeps only rows naming it. */
  repo: string;
  /** Runs dir holding metrics/merge-events.jsonl; defaultRouterRunsDir resolution. */
  runsDir?: string;
  /** Merge-events ledger path override (tests); skips the runs-dir resolution when set. */
  journalPath?: string;
  /** Bounded tail reader (tests); defaults to readLedgerTail at CHECK_FLAP_TAIL_BYTES. */
  readTail?: (path: string) => ReturnType<typeof readLedgerTail>;
  /** Clock anchoring the window and item evidence (default: now). */
  now?: Date;
  /** Most items one call emits (default CHECK_FLAP_BACKLOG_MAX_ITEMS, hard-capped). */
  limit?: number;
}

/**
 * Backlog items for the merge-events ledger's recurring same-head check
 * recoveries in the target repository. Total: any read or fold failure
 * yields no items rather than throwing into discovery.
 */
export async function checkFlapBacklogItems(opts: CheckFlapItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || !CLOUD_REPO_PATTERN.test(repo)) return [];
    const nowMs = (opts.now ?? new Date()).getTime();
    const runsDir = opts.runsDir ?? defaultRouterRunsDir();
    const journalPath = opts.journalPath ?? join(runsDir, MERGE_EVENTS_LEDGER_RELATIVE);
    const readTail = opts.readTail ?? ((path: string) => readLedgerTail(path, CHECK_FLAP_TAIL_BYTES));
    const read = await readTail(journalPath);
    if (read.state !== 'read') return [];
    const fold = foldCheckFlapRows(read.text, { nowMs });
    const repoKey = repo.toLowerCase();
    const cell = fold.cells.get(repoKey);
    if (cell === undefined || !checkFlapRecurring(cell)) return [];
    const limit = Math.max(1, Math.min(opts.limit ?? CHECK_FLAP_BACKLOG_MAX_ITEMS, CHECK_FLAP_ITEM_HARD_MAX));
    return [checkFlapItem(cell, repo, read.truncated)].slice(0, limit);
  } catch {
    return [];
  }
}
