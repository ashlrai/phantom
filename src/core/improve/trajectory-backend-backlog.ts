/**
 * Per-backend trajectory outcome quality → self-improvement backlog items.
 *
 * Phantom's trajectory join (`listTrajectoryRecords` +
 * `summarizeTrajectoryLearning`, the fold behind `trajectoryLearning` in
 * `phm fleet status --json`) reconstructs each dispatch-rooted trajectory
 * from the fleet's own ledgers and publishes, beside the pooled tallies and
 * the per-skill outcome rows, `producerOutcomes`: the same
 * learning-eligible population partitioned by the backend each record
 * carried. That partition answers "which agent backend's runs merge, and
 * which revert or regress after merge" — the per-producer quality signal
 * outcome-driven routing actually wants — but until now it only ever
 * reached `phm fleet status`, a report someone had to run and read. A
 * backend whose merges keep failing the standing post-merge verdicts is
 * recurring evidence the improvement loop should see as work, exactly like
 * the sibling trajectory-skill-outcome and trajectory-gap sources beside it.
 *
 * trajectoryBackendBacklogItems carries the same bounded projection into
 * discoverBacklog, so `phm improve discover` and the scheduler's
 * autoDiscover queue it exactly like those siblings.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. The projection is computed by the same bounded,
 *    never-throwing reads `phm fleet status` performs —
 *    listTrajectoryRecords over the windowed ledger tails plus the pure
 *    summarizeTrajectoryLearning fold. Nothing is written and no network
 *    is touched; a read failure degrades the affected source quality
 *    inside the projection rather than throwing here.
 *  - Standing post-merge verdicts only. realizedOutcomes attach solely to
 *    trajectories whose terminal outcome is merged, and only the
 *    'reverted' and 'regressed' verdicts count as adverse here — the
 *    deterministic post-merge records that the landed change did not hold.
 *    'followed-up' is quoted as context, never tallied adverse, and the
 *    pooled terminal tallies (pending/unknown/cancelled) are not quality
 *    evidence, so none of them can emit a cell.
 *  - Recurring bars only. A backend cell emits only when the backend
 *    produced at least TRAJECTORY_BACKEND_MIN_TRAJECTORIES learning-
 *    eligible trajectories, at least TRAJECTORY_BACKEND_MIN_MERGED of them
 *    merged (the realized-outcome denominator), at least
 *    TRAJECTORY_BACKEND_MIN_ADVERSE standing reverts-plus-regressions, and
 *    those adverse verdicts cover at least TRAJECTORY_BACKEND_ADVERSE_RATE
 *    of its merges — absolute recurrence plus a rate signature, the same
 *    shape the sibling trajectory feeds use. A backend below any bar stays
 *    quiet; 'unknown' (records that carried no backend) is evaluated like
 *    any row but its prompt names the attribution gap rather than guessing
 *    a producer.
 *  - Fleet machinery only. The trajectory projection describes this
 *    fleet's own ledgers, so items emit only for the fleet's own
 *    repository (ashlrai/phantom or its bare phantom shorthand).
 *  - Dedup is downstream. The item id hashes only the backend identity —
 *    never the counts or timestamps — so a refresh re-derives the same id
 *    and appendUserBacklogItems adds only what is new.
 *  - Every emitted prompt keeps the evidence framing: counts are quoted
 *    only as recorded, window and cohort sizes are named, the brief names
 *    the projection, the ledgers and the report command with the usual
 *    no-change escape.
 */
import { createHash } from 'node:crypto';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import {
  listTrajectoryRecords,
  summarizeTrajectoryLearning,
  type TrajectoryLearningStatus,
  type TrajectoryProducerOutcomeRow,
} from '../autonomy/trajectory-records.js';
import { scrubSecrets } from '../util/scrub.js';

/** Projection window: seven days, the same recurrence window the sibling trajectory feeds use. */
export const TRAJECTORY_BACKEND_WINDOW_HOURS = 24 * 7;
/** Trajectory cohort cap — the same 500 `phm fleet status` folds. */
export const TRAJECTORY_BACKEND_RECORD_LIMIT = 500;
/** Items one call may emit; the backend set is bounded but unbounded in principle. */
export const TRAJECTORY_BACKEND_MAX_ITEMS = 8;
const TRAJECTORY_BACKEND_ITEM_HARD_MAX = 25;
/**
 * Learning-eligible trajectories a backend needs before its outcome row is
 * recurring evidence at all — the fleet's recurring bar applied to one
 * producing backend.
 */
export const TRAJECTORY_BACKEND_MIN_TRAJECTORIES = 8;
/**
 * Merged trajectories a backend needs before its realized post-merge
 * verdicts mean anything — below this the adverse count is a anecdote, not
 * a rate.
 */
export const TRAJECTORY_BACKEND_MIN_MERGED = 4;
/**
 * Standing reverts-plus-regressions needed before a backend cell emits —
 * the absolute recurrence bar on the adverse verdicts themselves.
 */
export const TRAJECTORY_BACKEND_MIN_ADVERSE = 3;
/**
 * Share of a backend's merges that must end reverted or regressed before
 * the cell emits — the rate signature that keeps one unlucky cluster from
 * queueing a session on a mostly-healthy backend.
 */
export const TRAJECTORY_BACKEND_ADVERSE_RATE = 0.25;
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;

export interface TrajectoryBackendItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Projection window in hours (default TRAJECTORY_BACKEND_WINDOW_HOURS). */
  windowHours?: number;
  /** Trajectory cohort cap for the real read (default TRAJECTORY_BACKEND_RECORD_LIMIT). */
  recordLimit?: number;
  /** Most items one call emits (default TRAJECTORY_BACKEND_MAX_ITEMS, hard-capped). */
  limit?: number;
  /**
   * Injected projection (tests); skips the trajectory read when set. Same
   * contract as summarizeTrajectoryLearning's output: an explicit null
   * means the evidence is withheld, never zero-filled tallies.
   */
  summary?: TrajectoryLearningStatus | null;
}

/** Ledger-recorded names are unbounded text; flatten, scrub and cap before use. */
function fieldText(value: string, max: number = 96): string {
  return scrubSecrets(value).replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, max);
}

const NO_CHANGE = 'If the window has rolled forward, the counts trace to a bounded-cohort edge, a deliberate backend demotion already in flight, or post-merge verdicts that have since been remediated — report no-change and name the evidence.';

const EVIDENCE = 'The evidence is the trajectory-learning projection\'s `producerOutcomes` partition (`trajectoryLearning.producerOutcomes` in `phm fleet status --json`), computed by listTrajectoryRecords + summarizeTrajectoryLearning (src/core/autonomy/trajectory-records.ts) over the bounded windowed tails of the dispatch production-events, outcome, agent-action, decision, autonomy-evidence, worked, post-merge and skill-use ledgers. realizedOutcomes are the deterministic post-merge records attached to trajectories whose terminal outcome is merged: \'followed-up\' means the merge needed follow-up work, \'reverted\' means it was reverted on the default branch, \'regressed\' means it regressed after merge.';

interface Cell {
  key: string;
  title: string;
  prompt: string;
  /** Adverse verdicts over merges — the sort key, highest share first. */
  adverseShare: number;
}

function adverseCount(row: TrajectoryProducerOutcomeRow): number {
  return (row.realizedOutcomes?.reverted ?? 0) + (row.realizedOutcomes?.regressed ?? 0);
}

function backendCell(row: TrajectoryProducerOutcomeRow, windowHours: number): Cell | null {
  const backend = fieldText(row.backend, 64);
  if (backend === '') return null;
  const merged = row.terminalOutcomes.merged ?? 0;
  const adverse = adverseCount(row);
  // Absolute recurrence plus a rate signature on the merge denominator:
  // scattered post-merge attrition stays quiet, a backend whose merges keep
  // failing the standing verdicts does not.
  if (
    row.trajectories < TRAJECTORY_BACKEND_MIN_TRAJECTORIES ||
    merged < TRAJECTORY_BACKEND_MIN_MERGED ||
    adverse < TRAJECTORY_BACKEND_MIN_ADVERSE ||
    adverse < merged * TRAJECTORY_BACKEND_ADVERSE_RATE
  ) return null;
  const reverted = row.realizedOutcomes?.reverted ?? 0;
  const regressed = row.realizedOutcomes?.regressed ?? 0;
  const followedUp = row.realizedOutcomes?.['followed-up'] ?? 0;
  const unattributed = backend === 'unknown';
  const who = unattributed ? 'unattributed-backend' : `backend ${backend}`;
  return {
    key: `backend:${backend}`,
    adverseShare: adverse / merged,
    title: `${who} merges keep reverting or regressing (${adverse} of ${merged})`,
    prompt: [
      unattributed
        ? `Phantom's trajectory projection could not attribute ${row.trajectories} learning-eligible dispatch-rooted trajectories to a producing backend inside the ${windowHours}-hour window, and ${adverse} of their ${merged} merges ended reverted or regressed (${reverted} reverted, ${regressed} regressed${followedUp > 0 ? `, ${followedUp} followed-up` : ''}) — the landed work did not hold, and the records carried no backend field to name the producer.`
        : `Phantom's trajectory projection attributed ${row.trajectories} learning-eligible dispatch-rooted trajectories to backend ${backend} inside the ${windowHours}-hour window, and ${adverse} of their ${merged} merges ended reverted or regressed (${reverted} reverted, ${regressed} regressed${followedUp > 0 ? `, ${followedUp} followed-up` : ''}) — a recurring standing post-merge verdict that the landed work did not hold.`,
      '',
      `${EVIDENCE}`,
      '',
      unattributed
        ? 'Find out which producers these trajectories came from and why their merges fail the standing verdicts: check whether the trajectory records\' dispatch/outcome rows stopped carrying a backend field (a capture gap that also hides the producer from routing), then check the post-merge records for what reverted or regressed. Fix the capture or the producer\'s behavior in this repository\'s src/. ' + NO_CHANGE
        : `Find out why backend ${backend}'s merges keep failing the standing verdicts: check its recent trajectory records for what reverted or regressed (which repos, task classes or change shapes cluster), whether the failures are real quality signal versus a process artifact, and whether learned-seat-evidence already penalizes it enough or the signal needs a stronger response. Fix what lives here — the producer's dispatch path, its outcome capture, or the post-merge verdict join — in this repository's src/. ` + NO_CHANGE,
    ].join('\n'),
  };
}

function cellItem(cell: Cell, repo: string): CloudBacklogItem {
  const id = `trajectory-backend-${createHash('sha256').update(`trajectory-backend:${cell.key}`).digest('hex').slice(0, 16)}`;
  return {
    id,
    title: cell.title.slice(0, MAX_TITLE_CHARS),
    prompt: cell.prompt,
    area: 'trajectory-outcomes',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for per-backend trajectory outcome quality: one cell per
 * producing backend whose merged trajectories keep ending reverted or
 * regressed at the recurring bars. Total: a withheld projection, another
 * repository or any read failure yields no items rather than throwing into
 * discovery.
 */
export async function trajectoryBackendBacklogItems(opts: TrajectoryBackendItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    const target = repo.toLowerCase();
    if (target !== 'ashlrai/phantom' && target !== 'phantom') return [];
    const windowHours = opts.windowHours ?? TRAJECTORY_BACKEND_WINDOW_HOURS;
    const summary = opts.summary !== undefined
      ? opts.summary
      : summarizeTrajectoryLearning(
          listTrajectoryRecords({ windowHours, limit: opts.recordLimit ?? TRAJECTORY_BACKEND_RECORD_LIMIT }),
          windowHours,
        );
    if (summary === null) return [];

    const cells: Cell[] = [];
    for (const row of summary.producerOutcomes?.backends ?? []) {
      const cell = backendCell(row, windowHours);
      if (cell) cells.push(cell);
    }

    const limit = Math.max(1, Math.min(opts.limit ?? TRAJECTORY_BACKEND_MAX_ITEMS, TRAJECTORY_BACKEND_ITEM_HARD_MAX));
    // Worst offenders first (highest adverse share), then identity keys last
    // so the order is total and deterministic.
    cells.sort((a, b) => b.adverseShare - a.adverseShare || a.key.localeCompare(b.key));
    return cells.slice(0, limit).map((cell) => cellItem(cell, repo));
  } catch {
    return [];
  }
}
