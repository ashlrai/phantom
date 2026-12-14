/**
 * Test-supply starvation → self-improvement backlog items.
 *
 * WHY THIS FEED. Phantom's regression-test supply is a DRIVER-3 seam:
 * src/core/driver/test-supply.ts generateTestSupply mints
 * RQ-TESTSUPPLY-<digest> P1 queue lines — batches of 4-8 missing test
 * cases for one .test.* file ("Add tests to <file> for: <titles>") —
 * and src/core/driver/restock.ts restockTestQueue wraps it, returning
 * the appended queue for the caller to persist under the queue lock.
 * The reviewed gate `phm fleet test-supply` (src/cli/fleet-test-supply.ts
 * → src/core/driver/test-supply-run.ts) is the production caller: with
 * --apply it invokes restockTestQueue under the shared research-digest
 * lock and persists once. One producer now exists —
 * `phm fleet test-supply --emit-candidates` derives {repo, file, title}
 * triples from the checkout's own todo-mode vitest declarations — but
 * no journal records missing-case evidence for the other classes
 * (review-signals.jsonl journals finding counts only, never bodies or
 * paths; the CI flake journals name tests that already exist), and the
 * only scheduled consumer — the daemon's test-supply-probe job —
 * dry-runs the plan and journals tallies, applying it only while
 * foundry.testSupplyApply arms the write half (queue writes spend
 * dispatch capacity, so unattended apply stays an explicit owner
 * decision), so a human or agent must still assemble the remaining
 * evidence files by hand and run the gate unless that arming is set.
 * Until a minted id
 * lands, nothing reads the gap, so a designed work supply — regression
 * tests minted from real evidence — could starve forever without a
 * signal. testSupplyBacklogItems carries the reading into
 * discoverBacklog, so `phm improve discover` and the scheduler's
 * autoDiscover queue it like every sibling evidence feed.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. The runs dir's queue/router-queue.md is read through a
 *    bounded tail; nothing is written, no queue lock is taken and no
 *    network is touched.
 *  - Degraded evidence yields no items. An unreadable
 *    router-queue.md is unknown — never a guessed starvation tally.
 *  - The recorded window is stated. router-queue.md is read through
 *    readLedgerTail's bounded window; when it truncates, the item says
 *    the census covers the retained window only — a lower bound, not a
 *    full history.
 *  - Dedup is downstream. The item id is fixed, so a refresh re-derives
 *    the same id and appendUserBacklogItems adds only what is new;
 *    shifting counts do not spawn twin items, and a restored supply
 *    simply stops re-adding.
 *  - Emitted only for the fleet's own repository. The runs dir's queue
 *    describes this install's phantom checkout — self-improvement
 *    pointed at another repository never inherits evidence it cannot
 *    attribute (the same fleetRepoName rule the sibling feeds apply).
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { readLedgerTail } from '../router/outcomes.js';
import { latestTestSupplyProbeSupply } from './test-supply-probe-pass-journal.js';
import type { TestSupplyProbeSupply } from '../driver/test-supply-probe.js';

/** router-queue.md retained window — the RQ-TESTSUPPLY census shares it. */
export const TEST_SUPPLY_QUEUE_TAIL_BYTES = 8 * 1024 * 1024;
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** The fleet's own repository label: the queue corpus is this repo's supply. */
const FLEET_REPO_NAME = 'phantom';

const TESTSUPPLY_JOB_ID = /\bRQ-TESTSUPPLY-[A-Z0-9][A-Z0-9-]*/g;

export interface TestSupplyItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Runs dir holding queue/router-queue.md; $ASHLR_RUNS_DIR wins when absolute, else ~/.ashlr-runs. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Queue markdown path override (default: <runsDir>/queue/router-queue.md). */
  queuePath?: string;
}

/** The repository name both vocabularies record: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

interface SupplyEvidence {
  /** Distinct RQ-TESTSUPPLY- ids inside the retained queue window. */
  testSupplyIds: number;
  /** The bounded tail truncated — the census then covers the retained window only. */
  truncated: boolean;
  /**
   * The scheduled probe's newest measured supply block, when the pass
   * journal holds a scanned row — the item's measured-evidence upgrade.
   * Null is unknown (no scan yet, or the journal unreadable), never a
   * guessed zero.
   */
  probe: { at: string; supply: TestSupplyProbeSupply } | null;
}

/**
 * Gather the supply evidence. Returns null when the queue corpus is
 * unreadable — the feed then emits nothing rather than guessing. The
 * probe journal read is independent evidence: its failure degrades to
 * null (unknown), never to a failed feed.
 */
async function gatherSupplyEvidence(queuePath: string, runsDir: string): Promise<SupplyEvidence | null> {
  const queue = await readLedgerTail(queuePath, TEST_SUPPLY_QUEUE_TAIL_BYTES);
  if (queue.state !== 'read') return null;
  const probe = await latestTestSupplyProbeSupply(undefined, { runsDir }).catch(() => null);
  return {
    testSupplyIds: new Set(queue.text.match(TESTSUPPLY_JOB_ID) ?? []).size,
    truncated: queue.truncated,
    probe,
  };
}

const EVIDENCE = 'The evidence is the runs dir\'s queue/router-queue.md (~/.ashlr-runs or $ASHLR_RUNS_DIR) read through a bounded tail, read together with the seam\'s own source: src/core/driver/test-supply.ts generateTestSupply/planTestSupply is a pure planner, src/core/driver/restock.ts restockTestQueue is its persist wrapper, and src/core/driver/test-supply-run.ts behind `phm fleet test-supply` is the reviewed production caller — it loads caller-supplied JSON evidence and, with --apply, calls restockTestQueue under the shared research-digest lock. A candidate producer now exists for one evidence class — `phm fleet test-supply --emit-candidates` scans the checkout and writes the todo-mode declarations --candidates consumes — and the agent-derived classes have a drop point — metrics/test-supply-candidates.jsonl, one test-supply-candidate.v1 {repo,file,title} row per line that the probe folds into its measured plan and `phm fleet test-supply --candidates-journal` merges into the reviewed plan — but no journal records missing-case {file, title} evidence for the other classes beyond what agents append there, and the scheduled consumer that now exists (the daemon\'s test-supply-probe job, journaling to metrics/improve-test-supply-probe.jsonl) dry-runs the plan and, only while foundry.testSupplyApply arms it, persists the minted lines under the queue lock — unattended apply is an explicit owner arming, not a silent spend. A minted RQ-TESTSUPPLY- id persists on its queue row (READY, then CLAIMED/DONE/DROPPED) inside the retained window, so the census is the starvation reading.';

const NO_CHANGE = 'If the supply has since been fed — RQ-TESTSUPPLY- lines appear in router-queue.md, a candidate producer is recorded and foundry.testSupplyApply is armed (or deliberately left off as an owner spend decision), or the runs dir describes a different fleet install — or queueing regression-test work needs an owner decision this session cannot make, report no-change and name the evidence.';

function boundNote(truncated: boolean): string {
  return truncated
    ? ' The queue ledger was read through a bounded tail, so this census covers only the retained window — a lower bound, not the full history.'
    : '';
}

/**
 * The measured-evidence sentence: quote the scheduled probe's newest
 * scanned row when the pass journal holds one — files, cases, todo
 * candidates and (when the queue read landed) the dry-run plan's
 * tallies — or state plainly that no scan has completed yet. Unknown
 * stays unknown; the probe's own tallies are counts only.
 */
function probeNote(probe: SupplyEvidence['probe']): string {
  if (probe === null) {
    return ' The scheduled probe\'s pass journal holds no scanned row yet, so the supply measurement is unknown — not zero.';
  }
  const s = probe.supply;
  const journal = s.journalState === undefined ? ''
    : ` and ${s.journalCandidates ?? 'unknown'} agent-journaled candidate(s) ('${s.journalState}'${(s.journalIgnored ?? 0) > 0 ? `, ${s.journalIgnored} ignored line(s)` : ''})`;
  const scan = `its newest scan (${probe.at}) inventoried ${s.filesScanned} test file(s) holding ${s.cases} implemented case(s) and found ${s.todos} todo-mode candidate(s) across ${s.todoFiles} file(s)${journal}${s.truncatedFiles || s.truncatedBytes ? ' — truncated at an inventory bound, so these are lower bounds' : ''}`;
  if (s.queueState !== 'read') {
    return ` The scheduled probe's pass journal records that ${scan}; its queue read reported '${s.queueState}', so the plan preview did not run.`;
  }
  const plan = `the dry-run plan previewed ${s.batches ?? 'unknown'} batch(es) that would mint — ${s.withheldBelowMinimum ?? 'unknown'} group(s) withheld below the 4-case minimum, ${s.withheldAlreadyQueued ?? 'unknown'} withheld already-queued, ${s.droppedAlreadyKnown ?? 'unknown'} candidate(s) dropped already-known, ${s.droppedFileBusy ?? 'unknown'} dropped file-busy, ${s.droppedInvalidInput ?? 'unknown'} dropped invalid-input, against ${s.queueIds ?? 'unknown'} live RQ-TESTSUPPLY- queue id(s)`;
  return ` The scheduled probe's pass journal records that ${scan}; ${plan}.`;
}

function dormantPrompt(evidence: SupplyEvidence): string {
  return [
    'Phantom\'s regression-test supply is reachable but unfed: src/core/driver/test-supply.ts generateTestSupply mints RQ-TESTSUPPLY-<digest> P1 lines — batches of 4-8 missing test cases for one .test.* file ("Add tests to <file> for: <titles>", pool=codex-personal, tier=work, src=leader) — src/core/driver/restock.ts restockTestQueue wraps it for the caller to persist under the queue lock, and the reviewed gate `phm fleet test-supply` is now the production caller — but the retained queue/router-queue.md window still holds no RQ-TESTSUPPLY- job id: the designed supply has never queued work.',
    '',
    'generateTestSupply(input) takes caller-supplied candidates ({repo, file, title} triples naming cases that should exist), the repository\'s existing cases, files targeted by other active jobs, and a fresh full-queue snapshot; it dedups against existing cases and the queue, groups at most one batch per file, skips files any READY/CLAIMED/RUNNING row already targets, requires at least 4 remaining cases per file, and returns - READY lines of at most 8 cases each. restockTestQueue returns { queue, added } — the caller holds the queue lock and persists once, the same caller-owned contract restockQueue documents for the research seam. The consumer half is wired: `phm fleet test-supply --candidates <json> --existing <json> [--active <json>] [--queue <md>]` dry-runs the plan with full drop/withhold diagnostics, and `--apply` calls restockTestQueue under the shared research-digest lock and persists once (docs/TEST-SUPPLY.md). The producer half now covers one evidence class: `--emit-existing` and `--emit-candidates` scan a checkout\'s vitest declarations into both inputs — candidates are the todo-mode cases (test.todo/it.todo, title-only calls, {todo:true} options), the declared-but-non-verifying tests the supply exists to implement. The agent-derived evidence classes now have a drop point — metrics/test-supply-candidates.jsonl under the runs dir, one test-supply-candidate.v1 {repo, file, title} row per line appended through `phm fleet test-supply append <repo> <file> <title> [--source <label>] [--apply]` (appendTestSupplyCandidate, src/core/driver/test-supply-candidates.ts); the probe folds its valid rows into the measured plan and `phm fleet test-supply --candidates-journal` merges them into the reviewed plan. What is still missing is agents actually deriving and appending rows — review-signals.jsonl journals finding counts only, never bodies or paths, and the CI flake journals name tests that already exist and flake, so an agent must still derive each missing case from evidence it can name — and the apply half now exists opt-in: the daemon\'s test-supply-probe job dry-runs the plan on the self-improvement cadence and journals the measured tallies, and while foundry.testSupplyApply is armed the same pass persists the minted lines through restockTestQueue under the queue lock — unattended apply stays an explicit owner decision because minted rows are P1 dispatch work.',
    '',
    EVIDENCE,
    '',
    probeNote(evidence.probe),
    '',
    'The seam is pure and caller-owned by design, and its consumer is now a reviewed gate rather than a scheduler: feeding the supply needs honest evidence, and one producer now exists — `phm fleet test-supply --emit-existing existing.json --emit-candidates candidates.json --root <checkout>` writes both inputs from the checkout\'s own vitest declarations (todo-mode cases are the candidates; everything else dedups as existing). Candidates for evidence classes no scan can see still need an agent to derive {repo, file, title} triples from evidence it can name — never invented titles — recorded through `phm fleet test-supply append <repo> <file> <title> [--source <label>] --apply` (appendTestSupplyCandidate, or hand-written test-supply-candidate.v1 rows at <runs>/metrics/test-supply-candidates.jsonl) and merged into the reviewed plan via `phm fleet test-supply --candidates-journal <file>` before dry-run and `--apply`. Minted rows are P1 dispatch work, so unattended supply queueing is gated on foundry.testSupplyApply — set it only when the owner accepts the spend, and disarm it if the minted supply proves low-value; recording why the supply stays dormant is also a valid resolution — name it where the next audit reads it so this item stops re-asserting.',
    '',
    NO_CHANGE,
    '',
    boundNote(evidence.truncated),
  ].join('\n');
}

function supplyItem(title: string, prompt: string, repo: string): CloudBacklogItem {
  const id = `test-supply-${createHash('sha256').update('test-supply-dormant').digest('hex').slice(0, 16)}`;
  return {
    id,
    title: title.slice(0, MAX_TITLE_CHARS),
    prompt,
    area: 'test-supply',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for the dormant regression-test supply seam. Total: any
 * read failure yields no items rather than throwing into discovery.
 */
export async function testSupplyBacklogItems(opts: TestSupplyItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const home = opts.homeDir ?? homedir();
    const runsDir = opts.runsDir ?? (() => {
      const env = process.env['ASHLR_RUNS_DIR'];
      return env !== undefined && env.startsWith('/') ? env : join(home, '.ashlr-runs');
    })();
    const queuePath = opts.queuePath ?? join(runsDir, 'queue', 'router-queue.md');
    const evidence = await gatherSupplyEvidence(queuePath, runsDir);
    if (evidence === null || evidence.testSupplyIds > 0) return [];
    return [supplyItem('Regression-test supply seam has never queued a job', dormantPrompt(evidence), repo)];
  } catch {
    return [];
  }
}
