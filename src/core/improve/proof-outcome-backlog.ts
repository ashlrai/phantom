/**
 * Publisher proof ↔ post-merge outcome join → self-improvement backlog items.
 *
 * publish.sh runs `phm fleet proof capture` on every publish (a failed
 * capture ends the run as RESULT ABORT proof-capture) and the trusted
 * publisher's marker lands in <job>.publish as `PROOF <file> sha256:<dig>`.
 * `buildProofOutcomeReport` (the fold `phm fleet proof outcomes` prints)
 * joins those digest-bound fleet.proof.v1 envelopes to the eval report's
 * merged cohort: verified / needs-review / unreadable / absent /
 * unattributed per merge, plus whether the proof verdict agreed with the
 * realized durability. Until now that answer only ever reached the CLI
 * report — a recurring pattern (proofs flagging merges that hold, proofs
 * passing merges that revert, publish records whose proof marker or
 * envelope fails validation, merged jobs with no .publish record at all)
 * never became work.
 *
 * proofOutcomeBacklogItems carries the same fold into discoverBacklog, so
 * `phm improve discover` and the scheduler's autoDiscover queue it exactly
 * like the sibling post-merge, fleet-outcome-learning and policy sources
 * beside it.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. metrics/jobs.jsonl is read through readLedgerTail's
 *    bounded no-follow tail (the same bound the sibling feeders apply),
 *    the optional gh-shaped export through one bounded whole-file read of
 *    <runs>/metrics/eval-prs.json (the artifact dispatchd's eval-report
 *    probe writes; absent or oversized reads as no export, never a guess),
 *    the observation ledger through readPostMergeObservations' verified
 *    private-file read, and each candidate .publish/proof file through
 *    the join's own bounded no-follow reads. Nothing is written and no
 *    network, lock or git is touched.
 *  - Healthy-only evidence bar. A missing or unreadable jobs ledger
 *    yields no items, a degraded observation read withholds the whole
 *    source (a partial signed ledger under-counts, never invents), and a
 *    results dir that does not exist makes every proof 'absent' — the
 *    report cannot tell "no publish records" from "wrong directory", so
 *    the source stays quiet rather than queueing work on a guess.
 *  - The fold's own honesty carries through. The eval report is built
 *    with the same evidence bar postMergeBacklogItems applies plus the
 *    eval-prs export when the probe has written one: without it 'stable'
 *    is unreachable and every non-adverse merge past its window reads
 *    'unobserved', so items quote only what the join measured — proof
 *    states, predicted verdicts, durability labels and counts — never a
 *    durability percentage the fold could not resolve.
 *  - Recurring means recorded inside the window. Each cell emits only at
 *    PROOF_OUTCOME_RECURRING occurrences among the target repo's merged
 *    pull requests inside the report window — the fleet's
 *    RECURRING_FAILURES convention applied to realized proof evidence, so
 *    one unlucky merge never queues a session.
 *  - Target-repo scope only. The eval report's pull requests are filtered
 *    to the backlog target's owner/name before the join, so every tally,
 *    prediction score and example names merges into that repository —
 *    fleet-machinery evidence on another repo's merges never lands on
 *    this one. 'unattributed' merges (no producing job — outside-agent and
 *    other non-fleet merges) carry no proof evidence by construction and
 *    never emit.
 *  - Dedup is downstream. Item ids embed a stable hash of the cell kind
 *    and target repo — never the counts or timestamps — so a refresh
 *    re-derives the same id and appendUserBacklogItems adds only what is
 *    new; shifted tallies do not spawn twin items, and a cell that
 *    recovers simply stops re-adding.
 *  - Every emitted prompt keeps the evidence framing: counts are quoted
 *    only as recorded, urls and labels are scrubbed and flattened to one
 *    line, and the brief names the ledgers, the .publish/proof files and
 *    the report command with the usual no-change escape when the window
 *    no longer reproduces.
 */
import { createHash } from 'node:crypto';
import { statSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { buildFleetEvalReport, type EvalObservationRow, type FleetEvalReport } from '../fleet/eval-report.js';
import { readPostMergeObservations } from '../fleet/post-merge-observations.js';
import { evalPrsExportPath } from '../fleet/eval-prs-export.js';
import type { ProofReview } from '../fleet/proof-envelope.js';
import { buildProofOutcomeReport, type ProofOutcomeReport, type ProofOutcomeRow } from '../fleet/proof-outcome-join.js';
import { readLedgerTail, ROUTER_OUTCOME_LEDGER_RELATIVE } from '../router/outcomes.js';
import { scrubSecrets } from '../util/scrub.js';

/** Items one call may emit; the cells are bounded by construction but the cap stays honest. */
export const PROOF_OUTCOME_MAX_ITEMS = 4;
const PROOF_OUTCOME_ITEM_HARD_MAX = 10;
/**
 * Occurrences inside the window a cell needs before it counts as
 * recurring — the fleet's RECURRING_FAILURES convention the sibling feeds
 * apply to their own tallies.
 */
export const PROOF_OUTCOME_RECURRING = 3;
/**
 * The report window: the same 30 days postMergeBacklogItems folds,
 * generous enough for the observation passes' follow-up and stability
 * windows to have landed on the merged cohort.
 */
export const PROOF_OUTCOME_WINDOW_DAYS = 30;
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** The fleet's own repository label form normalized to owner/name for repo matching. */
const FLEET_REPO = 'ashlrai/phantom';
/** Example pull requests quoted per cell inside one prompt. */
const MAX_EXAMPLES = 3;
/** Ledger-recorded labels are unbounded text; flatten, scrub and cap before they reach a prompt. */
const MAX_FIELD_CHARS = 96;
/** The gh-shaped export writer bounds itself at 12 MiB; the read allows headroom, never more. */
const MAX_PRS_EXPORT_BYTES = 16 * 1024 * 1024;

export interface ProofOutcomeItemsOptions {
  /** Backlog target in owner/name form; proof cells describe merges into this repository. */
  repo: string;
  /** Runs dir holding metrics/jobs.jsonl and the <job>.publish records; $ASHLR_RUNS_DIR wins when set. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Directory holding <job>.publish and proof artifacts (default: the runs dir). */
  resultsDir?: string;
  /** Injected jobs-ledger content (tests); skips the ledger read when set. A bare string is a complete read, { text, truncated } a bounded tail. */
  jobsText?: string | { text: string; truncated: boolean };
  /**
   * Injected observation evidence (tests); skips the signed-ledger read
   * when set. Same shape buildFleetEvalReport consumes: the read's
   * sourceState plus the rows mapped to { outcome, mergeCommit,
   * confidence }.
   */
  observations?: { sourceState: 'healthy' | 'missing' | 'degraded'; rows: EvalObservationRow[] };
  /** Injected gh-shaped merged-PR export text (tests); skips the eval-prs.json read when set. */
  prsText?: string;
  /** Injected .publish/proof file reader (tests); forwarded to the join's read dep. */
  proofRead?: (path: string) => string | null;
  /** Injected proof verifier (tests); forwarded to the join's verify dep. */
  proofVerify?: (publishPath: string) => ProofReview;
  /** Report window in days (default PROOF_OUTCOME_WINDOW_DAYS). */
  windowDays?: number;
  /** Most items one call emits (default PROOF_OUTCOME_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Clock anchoring the report window (default: now). */
  now?: Date;
}

/** Ledger-recorded names are unbounded text; flatten, scrub and cap before use. */
function fieldText(value: string, max: number = MAX_FIELD_CHARS): string {
  return scrubSecrets(value).replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, max);
}

const NO_CHANGE = 'If the pattern no longer reproduces — the window rolled forward, the offending publishes changed, or the cause is owner-only (credentials, billing, a protected gate) — report no-change and name the evidence.';

/** Bounded whole-file read for the eval-prs export; null when absent, oversized or unreadable. */
async function readPrsExport(path: string): Promise<string | null> {
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(path, 'r');
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > MAX_PRS_EXPORT_BYTES) return null;
    const buffer = Buffer.alloc(stat.size);
    const { bytesRead } = await handle.read(buffer, 0, stat.size, 0);
    return buffer.subarray(0, bytesRead).toString('utf8');
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

type ProofCell = 'miss' | 'unreadable' | 'absent';

interface CellCandidate {
  cell: ProofCell;
  rows: ProofOutcomeRow[];
}

const CELL_TITLES: Record<ProofCell, string> = {
  miss: 'Proof verdicts keep disagreeing with merge durability',
  unreadable: 'Publish records keep failing proof validation',
  absent: 'Merged jobs keep missing publish records',
};

/** Newest-first example urls with their proof state and durability, scrubbed and capped. */
function exampleLine(rows: ProofOutcomeRow[]): string {
  const examples = [...rows]
    .sort((a, b) => b.url.localeCompare(a.url))
    .slice(0, MAX_EXAMPLES)
    .map((row) => `${fieldText(row.url, 160)} (${row.proofState}, ${row.durability})`);
  return examples.length > 0 ? ` Example pull requests: ${examples.join(', ')}.` : '';
}

/** proofState → durability tallies across a cell, quoted verbatim from the join. */
function stateDurabilityTally(rows: ProofOutcomeRow[]): string {
  const tally = new Map<string, number>();
  for (const row of rows) {
    const key = `${row.proofState} → ${row.durability}`;
    tally.set(key, (tally.get(key) ?? 0) + 1);
  }
  return [...tally.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([key, count]) => `${count} ${key}`).join(', ');
}

function proofOutcomePrompt(candidate: CellCandidate, report: ProofOutcomeReport, repo: string): string {
  const { cell, rows } = candidate;
  const count = rows.length;
  const window = report.window.days;
  const totals = report.totals;
  const coverage = `Across the ${window}-day window the join saw ${totals.merged} merged pull request(s) into '${fieldText(repo)}': ` +
    `${totals.withProof} carried a proof envelope (${totals.verified} verified, the rest needs-review), ` +
    `${totals.unreadable} unreadable, ${totals.absent} absent, ${totals.unattributed} unattributed.`;
  const evidence = 'The evidence is metrics/jobs.jsonl under the fleet runs directory (~/.ashlr-runs or $ASHLR_RUNS_DIR), the optional gh-shaped export at <runs>/metrics/eval-prs.json when dispatchd\'s eval-report probe has written one, the signed $ASHLR_HOME/fleet/post-merge-observations.jsonl ledger, and each merged job\'s <job>.publish PROOF marker plus fleet.proof.v1 envelope under the runs dir; `phm fleet proof outcomes --json` folds the same inputs into fleet.proof-outcomes.v1.';
  const bodies: Record<ProofCell, string> = {
    miss: [
      evidence,
      '',
      `The join scores each proof verdict against the merge's realized durability: a 'wrong' prediction means the proof state and the outcome disagreed — a needs-review proof preceding a stable merge (the flag did not matter) or a verified proof preceding an adverse merge (the proof missed what came back). ${count} merged pull request(s) into '${fieldText(repo)}' inside the window recorded a wrong prediction: ${stateDurabilityTally(rows)}.${exampleLine(rows)}`,
      '',
      coverage,
      '',
      `Proof verdicts that disagree with realized durability are evidence about the proof machinery itself, not about any one merge: find whether verifyProofResult's flag set (agent-asserted evidence, missing or mismatched receipts, failed recorded commands, unknown risk tier) is firing on merges that hold — captured envelopes always carry riskTier 'unknown', so a 'verified' state may be unreachable through the real capture path — or whether the adverse durability rows are mis-attributed. Fix the cause in this repository's proof capture, verification or durability-attribution machinery (src/core/fleet/proof-*.ts, the publish path's capture invocation, the observation ledger producers). ${NO_CHANGE}`,
    ].join('\n'),
    unreadable: [
      evidence,
      '',
      `${count} merged pull request(s) into '${fieldText(repo)}' inside the window had a .publish record whose PROOF marker or fleet.proof.v1 envelope failed validation — a missing or malformed marker line, a digest mismatch, an off-schema envelope, or a proof file that is gone or oversized. ${stateDurabilityTally(rows)}.${exampleLine(rows)}`,
      '',
      coverage,
      '',
      `publish.sh runs \`phm fleet proof capture\` on every publish and aborts the run (RESULT ABORT proof-capture) when it fails, so a current publish record should always carry a valid marker. Recurring unreadable records mean captures are being bypassed (a stale pinned publish.sh, a publish path that skips the capture step), proof artifacts are being lost or reaped after publish, or foreign writes are landing in the runs dir. Find which by reading the named jobs' .publish files and proof artifacts under the runs dir, then fix the cause in this repository's publish/proof machinery. ${NO_CHANGE}`,
    ].join('\n'),
    absent: [
      evidence,
      '',
      `${count} merged pull request(s) into '${fieldText(repo)}' inside the window were attributed to jobs with no <job>.publish record under the runs dir at all — the publish outcome, proof marker and RESULT line are all missing for merges the jobs ledger says this fleet produced. ${stateDurabilityTally(rows)}.${exampleLine(rows)}`,
      '',
      coverage,
      '',
      `A merged fleet pull request should always leave a .publish record: publish.sh writes RESULT PR on success and the proof marker rides inside it. Recurring absent records mean publish records are being lost (worktree or runs-dir reaping that removes .publish files, a publish path that never ran, or merges attributed to jobs that published elsewhere). Find which by checking the named jobs' records under the runs dir and the reap/retire paths that touch them, then fix the cause in this repository's fleet machinery. ${NO_CHANGE}`,
    ].join('\n'),
  };
  return bodies[cell];
}

function proofOutcomeItem(candidate: CellCandidate, report: ProofOutcomeReport, repo: string, targetRepo: string): CloudBacklogItem {
  const id = `proof-outcome-${candidate.cell}-${createHash('sha256').update(targetRepo).digest('hex').slice(0, 12)}`;
  return {
    id,
    title: CELL_TITLES[candidate.cell].slice(0, MAX_TITLE_CHARS),
    prompt: proofOutcomePrompt(candidate, report, repo),
    area: 'proof-outcomes',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for recurring proof↔outcome adverse evidence, bounded
 * cells first. Total: any read, degraded source, missing results dir or
 * fold failure yields no items rather than throwing into discovery.
 */
export async function proofOutcomeBacklogItems(opts: ProofOutcomeItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '') return [];
    const targetRepo = repo.toLowerCase() === 'phantom' ? FLEET_REPO : repo.toLowerCase();
    const home = opts.homeDir ?? homedir();
    const runsDir = opts.runsDir ?? process.env['ASHLR_RUNS_DIR'] ?? join(home, '.ashlr-runs');
    const resultsDir = opts.resultsDir ?? runsDir;
    // A results dir that is not there cannot tell "no publish records"
    // from "wrong directory" — every row would read 'absent' for the
    // wrong reason, so the source stays quiet.
    try {
      if (!statSync(resultsDir).isDirectory()) return [];
    } catch {
      return [];
    }

    const jobs = opts.jobsText !== undefined
      ? { state: 'read' as const, text: typeof opts.jobsText === 'string' ? opts.jobsText : opts.jobsText.text, truncated: typeof opts.jobsText === 'string' ? false : opts.jobsText.truncated }
      : await readLedgerTail(join(runsDir, ROUTER_OUTCOME_LEDGER_RELATIVE));
    if (jobs.state !== 'read') return [];

    const observations = opts.observations ?? (() => {
      const read = readPostMergeObservations();
      return {
        sourceState: read.sourceState,
        rows: read.observations.map((o): EvalObservationRow => ({
          outcome: o.outcome,
          mergeCommit: o.mergeCommit,
          confidence: o.confidence,
        })),
      };
    })();
    // Healthy-only evidence bar: 'missing' is a clean empty ledger (no
    // adverse rows can exist), 'degraded' means the signed read could not
    // be trusted — the source stays quiet rather than guessing which
    // merges came back adverse.
    if (observations.sourceState === 'degraded') return [];

    const prsText = opts.prsText !== undefined ? opts.prsText : await readPrsExport(evalPrsExportPath(runsDir));
    const nowMs = (opts.now ?? new Date()).getTime();
    const windowDays = opts.windowDays ?? PROOF_OUTCOME_WINDOW_DAYS;
    const evalReport: FleetEvalReport = buildFleetEvalReport({
      jobsText: { text: jobs.text, truncated: jobs.truncated },
      ...(prsText === null ? {} : { prsTexts: [prsText] }),
      observations,
      nowMs,
      windowDays,
    });
    // Scope the merged cohort to the backlog target before the join so
    // every total, rollup and example names only this repository's merges.
    const merged = evalReport.pullRequests.filter((pr) => pr.mergedAt !== null && pr.repo === targetRepo);
    if (merged.length === 0) return [];
    const scoped: FleetEvalReport = { ...evalReport, pullRequests: merged };

    const report = buildProofOutcomeReport(scoped, resultsDir, {
      ...(opts.proofRead !== undefined ? { read: opts.proofRead } : {}),
      ...(opts.proofVerify !== undefined ? { verify: opts.proofVerify } : {}),
    });
    // resultsDir.state 'absent' means no directory was supplied at all —
    // every row would read 'absent' for the wrong reason, so the source
    // stays quiet. A present-but-empty dir still reports honest absents.
    if (report.resultsDir.state === 'absent') return [];

    const misses = report.pullRequests.filter((row) => row.predicted === 'wrong');
    const unreadable = report.pullRequests.filter((row) => row.proofState === 'unreadable');
    const absent = report.pullRequests.filter((row) => row.proofState === 'absent');
    const cells: CellCandidate[] = [
      ...(misses.length >= PROOF_OUTCOME_RECURRING ? [{ cell: 'miss' as const, rows: misses }] : []),
      ...(unreadable.length >= PROOF_OUTCOME_RECURRING ? [{ cell: 'unreadable' as const, rows: unreadable }] : []),
      ...(absent.length >= PROOF_OUTCOME_RECURRING ? [{ cell: 'absent' as const, rows: absent }] : []),
    ];
    // Strongest recorded evidence first; identity fields last so the order is total.
    cells.sort((a, b) => b.rows.length - a.rows.length || a.cell.localeCompare(b.cell));
    const limit = Math.max(1, Math.min(opts.limit ?? PROOF_OUTCOME_MAX_ITEMS, PROOF_OUTCOME_ITEM_HARD_MAX));
    return cells.slice(0, limit).map((candidate) => proofOutcomeItem(candidate, report, repo, targetRepo));
  } catch {
    return [];
  }
}
