/**
 * outside-outcome-sync.ts — the self-improvement loop's recorder for
 * outside-PR outcome evidence.
 *
 * src/core/fleet/outside-pr-outcomes.ts measures merged PRs that are NOT
 * fleet work — community contributions the fleet's own ledgers never
 * see — but until now its only readers were the `phm fleet
 * outside-outcomes` report and the verse projection: a merged-then-
 * reverted outside PR left evidence only in a report someone had to run
 * and read. This module journals each sync's outcome rows plus one
 * coverage receipt into <runs>/metrics/outside-pr-outcomes.jsonl
 * (schemas fleet.outside-pr-outcome.v1 / fleet.outside-pr-closed.v1 /
 * fleet.outside-pr-scan.v1, the contract in
 * outside-pr-outcome-ledger.ts), where
 * src/core/improve/outside-pr-backlog.ts folds recurring reverts into
 * backlog items on the same cadence. The same pass also runs
 * listOutsidePrClosures — `gh pr list --state closed` — and journals
 * fleet.outside-pr-closed.v1 rows for outside PRs closed WITHOUT
 * merging, the outcome the merged scan cannot see; the pass is
 * best-effort beside the merged rows so a closures failure never costs
 * merged evidence.
 *
 * THE RULES, sharing empty-tag-sync.ts's shape:
 *   - JOURNAL GATES THE PASS. The journal's own tail is read first
 *     through readLedgerTail's bounded no-follow read; an unreadable or
 *     non-file journal skips the whole pass rather than risk appending
 *     duplicate verdict rows. 'missing' is a clean empty ledger.
 *   - VERDICT CHANGE APPENDS. A PR gets a new outcome row when it is
 *     first seen or its recorded evidence changes — the revert verdict
 *     flipping ('unknown' -> 'yes' when the revert ledger recovers
 *     counts), the recorded agent attribution upgrading (a row
 *     journaled before the declared "Agent used:" fill existed reads
 *     agent:null until the next pass's body read attributes it), the
 *     declared model label arriving or changing on the same evidence
 *     rule, or
 *     the merge's open timestamp / review evidence / CI verdict /
 *     recorded diff size / area labels / recorded base branch and its
 *     default-branch verdict changing as gh reports them (a review
 *     landing after merge, a bounded evidence read arriving late, the
 *     repo's `gh api` default-branch read landing after the row was
 *     first journaled, or a row journaled before the fields existed
 *     being rewritten once).
 *     An unchanged evidence tuple appends nothing, so steady state
 *     costs one scan row per pass.
 *   - SCAN ROW IS THE RECEIPT. Every pass that got a real gh read
 *     (sourceState 'healthy' or 'degraded') appends one
 *     fleet.outside-pr-scan.v1 row recording source state, window and
 *     per-repo read health — the fold's coverage honesty. An absent gh
 *     ('missing') writes nothing: no tool, no evidence.
 *   - BOUNDED AND BEST-EFFORT. The journal tail read is capped; the
 *     pass never throws — ledger problems come back as `state`, write
 *     problems as `state: 'error'`.
 */
import { appendFile, mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import { readLedgerTail, type LedgerReadState } from '../router/outcomes.js';
import {
  listOutsidePrClosures,
  listOutsidePrOutcomes,
  type ListOutsidePrClosuresOptions,
  type ListOutsidePrOutcomesOptions,
  type OutsidePrClosureV1,
  type OutsidePrClosuresV1,
  type OutsidePrOutcomeV1,
  type OutsidePrOutcomesV1,
  type OutsidePrReviewEvidence,
} from './outside-pr-outcomes.js';
import {
  OUTSIDE_PR_CLOSED_SCHEMA,
  OUTSIDE_PR_OUTCOME_SCHEMA,
  OUTSIDE_PR_SCAN_SCHEMA,
  outsidePrJournalKey,
  outsidePrOutcomeJournalPath,
  parseOutsidePrOutcomeJournal,
  type OutsidePrClosedJournalRow,
  type OutsidePrJournalParse,
  type OutsidePrOutcomeJournalRow,
  type OutsidePrScanJournalRow,
} from './outside-pr-outcome-ledger.js';

/** Journal tail cap for the dedup read — the same 8 MiB bound the sibling outcome ledgers use. */
export const OUTSIDE_OUTCOME_JOURNAL_TAIL_BYTES = 8 * 1024 * 1024;

export interface OutsideOutcomeSyncOptions extends ListOutsidePrOutcomesOptions {
  /** Journal path override; default <runsDir>/metrics/outside-pr-outcomes.jsonl. */
  journalPath?: string;
  /**
   * Injected outcomes read (tests); receives every list option verbatim,
   * including `now`, `gh`, `days`, `limit` and the discovery seams.
   */
  list?: (opts: ListOutsidePrOutcomesOptions) => Promise<OutsidePrOutcomesV1>;
  /**
   * Injected closures read (tests); receives the same option fields the
   * outcomes read gets. Absent, listOutsidePrClosures runs the
   * `gh pr list --state closed` pass.
   */
  listClosures?: (opts: ListOutsidePrClosuresOptions) => Promise<OutsidePrClosuresV1>;
}

export interface OutsideOutcomeSyncResult {
  /** Health of the journal tail the dedup read saw; 'error' when the append failed. */
  state: LedgerReadState | 'error';
  journalPath: string;
  /** The outcomes read's source state; null when the read never ran or threw. */
  sourceState: OutsidePrOutcomesV1['sourceState'] | null;
  /** fleet.outside-pr-outcome.v1 rows appended this pass. */
  appended: number;
  /** fleet.outside-pr-closed.v1 rows appended this pass (0 when the closures read did not run or failed). */
  closuresAppended: number;
  /** True when this pass's fleet.outside-pr-scan.v1 coverage row was appended. */
  scanAppended: boolean;
  /** Distinct outside PRs the journal tail already carried (plus this pass's). */
  seen: number;
  /** True when the journal tail dropped older bytes — earlier verdicts may be missing. */
  truncated: boolean;
}

function skipped(
  state: OutsideOutcomeSyncResult['state'],
  journalPath: string,
  sourceState: OutsideOutcomeSyncResult['sourceState'] = null,
): OutsideOutcomeSyncResult {
  return { state, journalPath, sourceState, appended: 0, closuresAppended: 0, scanAppended: false, seen: 0, truncated: false };
}

/**
 * The mutable evidence one outcome row records, as the dedup compares it:
 * the revert verdict plus the recorded agent attribution and declared
 * model label, the merge's
 * open timestamp, review evidence, CI verdict, recorded diff size,
 * area labels, recorded base branch and its default-branch verdict.
 * gh's fields are frozen at merge except reviews (a review
 * can land after merge), ci, agent, model and areas (the bounded per-PR
 * evidence read can fail, arrive after the row was first journaled, or
 * newly fill the declared "Agent used:" line / its model aside / file-path labels on a
 * row journaled before those reads existed), diff (a row journaled
 * before the fields existed gets its first recorded triple once) and
 * the base pair (the merged list's baseRefName arrives with the field
 * itself, the `gh api` default-branch read can land or recover on a
 * later pass), so
 * any change here is a real evidence change worth a new row —
 * last-line-wins keeps the newest.
 */
function outcomeEvidence(row: {
  reverted: OutsidePrOutcomeJournalRow['reverted'];
  agent: OutsidePrOutcomeJournalRow['agent'];
  model: OutsidePrOutcomeJournalRow['model'];
  createdAt: string | null;
  reviews: OutsidePrReviewEvidence | null;
  ci: OutsidePrOutcomeJournalRow['ci'];
  diff: OutsidePrOutcomeJournalRow['diff'];
  areas: OutsidePrOutcomeJournalRow['areas'];
  baseRefName: OutsidePrOutcomeJournalRow['baseRefName'];
  baseIsDefault: OutsidePrOutcomeJournalRow['baseIsDefault'];
}): string {
  return JSON.stringify([
    row.reverted, row.agent ?? null, row.model ?? null, row.createdAt, row.reviews?.decision ?? null, row.reviews?.latest ?? null, row.ci ?? null,
    row.diff === null ? null : [row.diff.additions, row.diff.deletions, row.diff.changedFiles],
    row.areas ?? null,
    row.baseRefName ?? null, row.baseIsDefault ?? null,
  ]);
}

function outcomeJournalRow(at: string, repo: string, pr: OutsidePrOutcomeV1): OutsidePrOutcomeJournalRow {
  return {
    v: 1,
    kind: OUTSIDE_PR_OUTCOME_SCHEMA,
    at,
    repo,
    number: pr.number,
    title: pr.title,
    author: pr.author,
    // The outcomes read attributes agent by recorded evidence —
    // branch/login convention first, else the body's declared
    // "Agent used:" product (outside-pr-outcomes.ts); null stays the
    // honest unattributed bucket. model is the declared model label the
    // same line recorded, only when consistent with that attribution.
    agent: pr.agent,
    model: pr.model,
    mergedAt: pr.mergedAt,
    createdAt: pr.createdAt,
    reviews: pr.reviews,
    ci: pr.ci,
    diff: pr.diff,
    areas: pr.areas,
    // The merge's recorded target: gh's base ref plus the repo's
    // default-branch verdict the outcomes read resolved — the
    // deployment evidence the telemetry fold stamps on, never an
    // assumption that every outside merge reached production.
    baseRefName: pr.baseRefName,
    baseIsDefault: pr.baseIsDefault,
    reverted: pr.reverted,
  };
}

/**
 * The mutable evidence one closed row records, as the dedup compares it —
 * the outcome tuple minus `reverted` (a PR that never landed has nothing
 * to revert) and minus the close stamp itself (gh freezes closedAt once
 * the PR closes). A review, CI, declared-agent/model or file-path read
 * arriving after the row was first journaled, or a pre-fields row
 * being rewritten, appends once.
 */
function closedEvidence(row: {
  agent: OutsidePrClosedJournalRow['agent'];
  model: OutsidePrClosedJournalRow['model'];
  closedAt: string;
  createdAt: string | null;
  reviews: OutsidePrReviewEvidence | null;
  ci: OutsidePrClosedJournalRow['ci'];
  diff: OutsidePrClosedJournalRow['diff'];
  areas: OutsidePrClosedJournalRow['areas'];
}): string {
  return JSON.stringify([
    row.agent ?? null, row.model ?? null, row.closedAt, row.createdAt, row.reviews?.decision ?? null, row.reviews?.latest ?? null, row.ci ?? null,
    row.diff === null ? null : [row.diff.additions, row.diff.deletions, row.diff.changedFiles],
    row.areas ?? null,
  ]);
}

function closedJournalRow(at: string, repo: string, pr: OutsidePrClosureV1): OutsidePrClosedJournalRow {
  return {
    v: 1,
    kind: OUTSIDE_PR_CLOSED_SCHEMA,
    at,
    repo,
    number: pr.number,
    title: pr.title,
    author: pr.author,
    agent: pr.agent,
    model: pr.model,
    closedAt: pr.closedAt,
    createdAt: pr.createdAt,
    reviews: pr.reviews,
    ci: pr.ci,
    diff: pr.diff,
    areas: pr.areas,
  };
}

function scanJournalRow(at: string, outcomes: OutsidePrOutcomesV1): string {
  const row: OutsidePrScanJournalRow = {
    v: 1,
    kind: OUTSIDE_PR_SCAN_SCHEMA,
    at,
    sourceState: outcomes.sourceState,
    windowDays: outcomes.windowDays,
    since: outcomes.since,
    revertLedger: outcomes.revertLedger,
    repos: outcomes.repos.map((repo) => ({
      repo: repo.repo,
      state: repo.state,
      listed: repo.listed,
      hitLimit: repo.hitLimit,
      prs: repo.prs.length,
    })),
  };
  return JSON.stringify(row);
}

/**
 * Refresh the outside-PR outcome journal from one live outcomes read.
 * Runs inside the cloud scheduler's hourly improve tick beside
 * autoDiscover; safe to call any time. Never throws: journal problems
 * come back as `state`, and an absent gh writes nothing.
 */
export async function syncOutsidePrOutcomes(
  opts: OutsideOutcomeSyncOptions = {},
): Promise<OutsideOutcomeSyncResult> {
  const { journalPath: journalOverride, list, listClosures, ...listOpts } = opts;
  const runsDir = opts.runsDir ?? process.env['ASHLR_RUNS_DIR'] ?? join(homedir(), '.ashlr-runs');
  const journalPath = journalOverride ?? outsidePrOutcomeJournalPath(runsDir);
  try {
    // The journal gates the pass: without a readable verdict map a write
    // could append a second row for an already-recorded verdict, so an
    // unreadable or non-file journal skips the gh read entirely rather
    // than risk duplicate evidence. 'missing' is a clean empty ledger.
    const read = await readLedgerTail(journalPath, OUTSIDE_OUTCOME_JOURNAL_TAIL_BYTES);
    if (read.state !== 'read' && read.state !== 'missing') return skipped(read.state, journalPath);
    const truncated = read.state === 'read' ? read.truncated : false;
    const parsed: OutsidePrJournalParse = read.state === 'read'
      ? parseOutsidePrOutcomeJournal(read.text)
      : { verdicts: new Map(), outcomes: [], closures: [], scan: null, scans: [], ignored: 0 };

    const outcomes = await (list ?? listOutsidePrOutcomes)(listOpts);
    const sourceState = outcomes.sourceState;
    if (sourceState === 'missing') {
      return {
        state: read.state, journalPath, sourceState,
        appended: 0, closuresAppended: 0, scanAppended: false, seen: parsed.verdicts.size, truncated,
      };
    }

    const at = (listOpts.now ?? (() => new Date()))().toISOString();
    const lines: string[] = [];
    let appended = 0;
    // Newest journaled row per PR: the dedup compares the full recorded
    // evidence (verdict + agent attribution + open stamp + review/CI/diff
    // evidence), so a review landing after merge, a late CI or declared-
    // agent read or a pre-fields row being rewritten appends once, then
    // goes quiet.
    const latestByKey = new Map(parsed.outcomes.map((row) => [outsidePrJournalKey(row.repo, row.number), row]));
    for (const repo of outcomes.repos) {
      for (const pr of repo.prs) {
        const key = outsidePrJournalKey(repo.repo, pr.number);
        const row = outcomeJournalRow(at, repo.repo, pr);
        const prev = latestByKey.get(key);
        if (prev !== undefined && outcomeEvidence(prev) === outcomeEvidence(row)) continue;
        latestByKey.set(key, row);
        lines.push(JSON.stringify(row));
        appended += 1;
      }
    }

    // Closures pass: the same journal gains fleet.outside-pr-closed.v1
    // rows for outside PRs closed WITHOUT merging — the outcome the
    // merged scan cannot see. Best-effort beside the merged rows: a
    // closures read that throws or reports 'missing' appends nothing
    // and never costs the merged evidence already gathered, and an
    // unchanged evidence tuple appends nothing so steady state still
    // costs only the scan receipt.
    let closuresAppended = 0;
    let latestClosed: Map<string, OutsidePrClosedJournalRow> | null = null;
    try {
      const closures = await (listClosures ?? listOutsidePrClosures)(listOpts);
      if (closures.sourceState !== 'missing') {
        latestClosed = new Map(parsed.closures.map((row) => [outsidePrJournalKey(row.repo, row.number), row]));
        for (const repo of closures.repos) {
          for (const pr of repo.prs) {
            const key = outsidePrJournalKey(repo.repo, pr.number);
            const row = closedJournalRow(at, repo.repo, pr);
            const prev = latestClosed.get(key);
            if (prev !== undefined && closedEvidence(prev) === closedEvidence(row)) continue;
            latestClosed.set(key, row);
            lines.push(JSON.stringify(row));
            closuresAppended += 1;
          }
        }
      }
    } catch { /* closures are additive evidence; never block the merged rows */ }

    lines.push(scanJournalRow(at, outcomes));

    await mkdir(dirname(journalPath), { recursive: true });
    await appendFile(journalPath, `${lines.join('\n')}\n`, { mode: 0o600 });
    return {
      state: read.state, journalPath, sourceState,
      // seen = distinct PRs known after this pass: the journaled keys plus
      // any first-seen ones (evidence-changed keys were already counted).
      appended, closuresAppended, scanAppended: true,
      // seen = distinct PRs known after this pass across both row kinds:
      // merged keys plus closed keys (a close→reopen→merge lifecycle
      // shares the key, so the union, not the sum, is the count).
      seen: latestClosed === null
        ? latestByKey.size
        : new Set([...latestByKey.keys(), ...latestClosed.keys()]).size,
      truncated,
    };
  } catch {
    return skipped('error', journalPath);
  }
}
