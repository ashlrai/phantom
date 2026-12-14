/**
 * skill-jobs-evidence.ts — read-only join of learned skill cards to the
 * jobs-ledger outcome evidence their recorded source job ids cite.
 *
 * The learned-skills pipeline is deliberately dormant: the post-merge
 * credit release hold keeps every attested card unselectable, so
 * observeShadowSkills records no skill-use events and the trajectory
 * outcome projection `phm skills list --outcomes` joins stays empty.
 * The one outcome evidence the corpus does carry today is the
 * jobs.jsonl fold behind the daemon's skill-nudge off-tick job: every
 * shadow draft card records up to sixteen `sourceJobIds` — the failed
 * jobs whose recurring class (or retry/recut) met the drafting bar plus
 * the latest qualifying merge — in src/core/fleet/skill-nudge.ts. This
 * module reads that same ledger tail plus the termination journals'
 * synthesized outcome rows (fleet/jobs-ledger-dialect.ts — the
 * watchdog reap kills and stray-stop reaper audit records jobs.jsonl
 * never gets, placed ahead of the tail so recorded ledger verdicts stay
 * authoritative), folds it through the same
 * `skillNudgeJobsFromLedger` (with the same standing revert keys and
 * red-master breakage keys the daemon supplies), and tallies what became of each card's cited jobs:
 * held merges, recorded reverts, recorded master breakages, failures,
 * empty and cancelled finishes, still-pending jobs and ids the retained
 * tail never saw.
 *
 * It is read-only analysis of evidence already recorded; it writes
 * nothing, mints no cards, attests nothing and touches no network.
 *
 * Honesty rules, same as every other outcome consumer:
 *  - `cited` counts the distinct ids the newest card revision recorded
 *    in `sourceJobIds`; a card that recorded none joins no tally and
 *    the entry's `jobs` field stays absent — unmeasured, never zero.
 *  - `resolved` counts cited jobs the retained fold resolved to a
 *    terminal outcome (merged/failed/empty/cancelled). The buckets
 *    partition it: `held` is a merged outcome with no recorded revert
 *    and no recorded master breakage, `reverted` a merged outcome
 *    recorded as reverted (the same reverted flag the draft rules
 *    discount on — it takes precedence when a merge carries both
 *    marks), `brokeMaster` a merged, un-reverted outcome whose standing
 *    PR stands in the red-master breakage set (the merge is recorded as
 *    having broken the default branch — held-merge evidence that did
 *    not hold, counted here rather than in `held`), and
 *    `failed`/`empty`/`cancelled` the remaining terminal words
 *    verbatim. A revert or breakage mark on a non-merged outcome still
 *    tallies under its outcome word — the terminal verdict is the
 *    bucket, the flag is merge evidence.
 *  - `pending` counts cited jobs the fold saw but that carry no
 *    terminal outcome yet; `unseen` counts cited ids absent from the
 *    retained fold entirely — aged out of the bounded tail or never
 *    ledgered. Both are coverage, not failure: `cited` always equals
 *    `resolved + pending + unseen`.
 *  - The ledger read reports its own state (`read`/`missing`/
 *    `unreadable`/`not-file`) and `truncated` flag; tallies exist only
 *    on `read`, and a cut tail means early cited jobs may have aged
 *    out — exactly what `unseen` then honestly counts.
 *  - Deterministic: ids dedupe through a Set, so a card citing the
 *    same job twice counts it once.
 */
import { join } from 'node:path';
import {
  MERGE_BISECT_TAIL_BYTES, redMasterBreakageKeys, RED_MASTER_JOURNAL_RELATIVE,
} from '../improve/merge-bisect-backlog.js';
import { revertedPrKeys } from '../improve/reverted.js';
import {
  readLedgerTail,
  resolveRouterRunsDir,
  ROUTER_OUTCOME_LEDGER_RELATIVE,
  type LedgerTailRead,
  type LedgerTailState,
} from '../router/outcomes.js';
import {
  DISPATCH_EVENTS_LEDGER, JOB_STOPS_LEDGER, STUCK_JOBS_LEDGER,
  terminationOutcomeLedgerRows,
} from './jobs-ledger-dialect.js';
import { skillNudgeJobsFromLedger, type SkillNudgeJob } from './skill-nudge.js';

/** Per-card jobs-ledger outcome tallies for the ids `sourceJobIds` cited. */
export interface SkillJobsTally {
  /** Distinct job ids the card revision recorded in `sourceJobIds`. */
  cited: number;
  /** Cited jobs the retained fold resolved to a terminal outcome. */
  resolved: number;
  /** Of resolved, merged with no recorded revert or master breakage — the held merges. */
  held: number;
  /** Of resolved, merged recorded as reverted — counted in resolved, never in held; wins over brokeMaster when both marks stand. */
  reverted: number;
  /** Of resolved, merged, un-reverted and recorded as a red-master culprit — the merge broke the default branch; counted in resolved, never in held. */
  brokeMaster: number;
  /** Of resolved, terminal outcome `failed`. */
  failed: number;
  /** Of resolved, terminal outcome `empty`. */
  empty: number;
  /** Of resolved, terminal outcome `cancelled`. */
  cancelled: number;
  /** Cited jobs the fold saw but that carry no terminal outcome yet. */
  pending: number;
  /** Cited ids absent from the retained fold — aged out or never ledgered; unknown stays counted here. */
  unseen: number;
}

/**
 * Pure: tally one card's recorded source job ids against the folded
 * jobs ledger. Returns undefined when the card recorded no usable ids —
 * the caller leaves `jobs` absent rather than printing a zeroed tally.
 * Ids the fold never produced count under `unseen`; fold rows without a
 * terminal outcome count under `pending`.
 */
export function foldSkillCardJobs(
  sourceJobIds: readonly string[] | undefined,
  jobsById: ReadonlyMap<string, SkillNudgeJob>,
): SkillJobsTally | undefined {
  if (!Array.isArray(sourceJobIds)) return undefined;
  const cited = new Set<string>();
  for (const id of sourceJobIds) {
    if (typeof id === 'string' && id) cited.add(id);
  }
  if (cited.size === 0) return undefined;
  const tally: SkillJobsTally = {
    cited: cited.size, resolved: 0, held: 0, reverted: 0, brokeMaster: 0,
    failed: 0, empty: 0, cancelled: 0, pending: 0, unseen: 0,
  };
  for (const id of cited) {
    const job = jobsById.get(id);
    if (job === undefined) { tally.unseen += 1; continue; }
    if (job.outcome === undefined) { tally.pending += 1; continue; }
    tally.resolved += 1;
    if (job.outcome === 'merged') {
      if (job.reverted === true) tally.reverted += 1;
      else if (job.brokeMaster === true) tally.brokeMaster += 1;
      else tally.held += 1;
    } else if (job.outcome === 'failed') tally.failed += 1;
    else if (job.outcome === 'empty') tally.empty += 1;
    else tally.cancelled += 1;
  }
  return tally;
}

/** What `phm skills list --jobs` joins per card, plus the ledger's own health. */
export interface SkillJobsEvidenceRead {
  /** Health of the jobs.jsonl tail; only 'read' carries folded jobs. */
  state: LedgerTailState;
  /** True when the tail dropped older bytes — early cited jobs may be out of window. */
  truncated: boolean;
  /** Folded jobs-ledger rows keyed by job id; empty unless state === 'read'. */
  jobsById: ReadonlyMap<string, SkillNudgeJob>;
}

export interface SkillJobsEvidenceOptions {
  /** Fleet runs dir; defaults to ASHLR_RUNS_DIR then ~/.ashlr-runs (same as skill-nudge). */
  runsDir?: string;
  /** Injected jobs-ledger tail text; skips the jobs.jsonl read when set. */
  jobsText?: string;
  /**
   * Standing revert keys (`owner/repo#n`) the caller resolved — the same
   * set the daemon's skill-nudge sync consumes (outcome-ledger,
   * cloud-task, revert-outcomes-ledger and post-merge observation
   * detections). Absent resolves them from the same sources; explicit
   * null or an empty set disables only the standing-set join — per-row
   * revert evidence still counts.
   */
  revertedPrKeys?: ReadonlySet<string> | null;
  /**
   * Standing red-master breakage keys (`owner/repo#n` culprit PRs) — the
   * same set the daemon's skill-nudge sync resolves from
   * <runsDir>/metrics/red-master.jsonl. Absent reads that journal's
   * bounded tail (MERGE_BISECT_TAIL_BYTES, the canonical fold's own
   * bound); explicit null disables only the breakage join — per-row
   * evidence still counts, and a missing or unreadable journal
   * contributes nothing, never a guessed culprit.
   */
  breakagePrKeys?: ReadonlySet<string> | null;
  now?: () => Date;
}

export interface SkillJobsEvidenceDeps {
  /** Injected tail reader (tests); defaults to the bounded readLedgerTail. */
  readTail?: (path: string) => Promise<LedgerTailRead>;
  /** Injected standing-key resolver (tests); defaults to revertedPrKeys(). */
  resolveRevertedKeys?: () => ReadonlySet<string> | null;
}

function defaultRevertedKeys(): ReadonlySet<string> | null {
  try {
    return revertedPrKeys();
  } catch {
    return null;
  }
}

/**
 * Read and fold the fleet jobs ledger for the skills list's per-card
 * evidence join. Never throws: ledger problems come back as `state`.
 * The standing revert-key resolution is best-effort — a failure there
 * withholds only the standing-set join, never the fold itself.
 */
export async function readSkillJobsEvidence(
  opts: SkillJobsEvidenceOptions = {},
  deps: SkillJobsEvidenceDeps = {},
): Promise<SkillJobsEvidenceRead> {
  const empty = { state: 'missing' as LedgerTailState, truncated: false, jobsById: new Map<string, SkillNudgeJob>() };
  try {
    const runsDir = resolveRouterRunsDir(opts.runsDir);
    const jobsPath = join(runsDir, ROUTER_OUTCOME_LEDGER_RELATIVE);
    const readTail = deps.readTail ?? readLedgerTail;
    const tail = opts.jobsText !== undefined
      ? { state: 'read' as const, text: opts.jobsText, truncated: false }
      : await readTail(jobsPath);
    if (tail.state !== 'read') return { ...empty, state: tail.state };
    let keys: ReadonlySet<string> | null | undefined = opts.revertedPrKeys;
    if (keys === undefined) {
      try {
        keys = (deps.resolveRevertedKeys ?? defaultRevertedKeys)();
      } catch {
        keys = null;
      }
    }
    const now = opts.now ?? (() => new Date());
    const nowMs = now().getTime();
    // The termination journals' synthesized outcome rows — best-effort
    // evidence: an unreadable or absent journal folds as no rows, never
    // as a read failure. The red-master breakage join reads its own
    // journal under the canonical fold's bounded tail; an injected
    // readTail replaces the filesystem read wholesale, bound included.
    const journalText = async (path: string, maxBytes?: number): Promise<string | null> => {
      try {
        const read = deps.readTail !== undefined
          ? await deps.readTail(path)
          : await readLedgerTail(path, maxBytes);
        return read.state === 'read' ? read.text : null;
      } catch {
        return null;
      }
    };
    const [eventsText, stopsText, ghostsText] = await Promise.all([
      journalText(join(runsDir, DISPATCH_EVENTS_LEDGER)),
      journalText(join(runsDir, JOB_STOPS_LEDGER)),
      journalText(join(runsDir, STUCK_JOBS_LEDGER)),
    ]);
    let breakageKeys = opts.breakagePrKeys;
    if (breakageKeys === undefined) {
      const text = await journalText(join(runsDir, RED_MASTER_JOURNAL_RELATIVE), MERGE_BISECT_TAIL_BYTES);
      breakageKeys = text === null ? null : redMasterBreakageKeys(text);
    }
    const synthesized = terminationOutcomeLedgerRows(tail.text, eventsText, stopsText, ghostsText, nowMs);
    const folded = skillNudgeJobsFromLedger(
      synthesized === null ? tail.text : `${synthesized}\n${tail.text}`,
      keys,
      nowMs,
      breakageKeys,
    );
    const jobsById = new Map<string, SkillNudgeJob>();
    for (const job of folded) jobsById.set(job.id, job);
    return { state: 'read', truncated: tail.truncated, jobsById };
  } catch {
    return { ...empty, state: 'unreadable' };
  }
}
