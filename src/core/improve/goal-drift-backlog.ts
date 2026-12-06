/**
 * Goal drift → self-improvement backlog items.
 *
 * Phantom's conductor goals (`~/.ashlr/goals/<id>.json`, read by
 * `listGoals`) are the fleet's own declared objectives, and
 * `bindGoalMetrics` (src/core/fleet/goal-metrics.ts) already binds each
 * open goal's objective wording to a measured number the fleet
 * computes — merges-per-hour or open-dirty-prs — the same binding the
 * Verse goals pane renders. `planGoalDriftIdeas`
 * (src/core/fleet/goal-drift-ideas.ts) turns a bound goal whose metric
 * is live, worsening and (when the caller supplies one) behind target
 * into one `goal-drift` idea — a tested pure planner that until now had
 * no caller at all: the module sat in docs/fleet/unwired-modules.md
 * awaiting exactly this feed.
 *
 * goalDriftBacklogItems carries that planner into discoverBacklog, so
 * `phm improve discover` and the scheduler's autoDiscover queue the
 * work a drifting goal asks for exactly like the sibling evidence
 * feeds beside it.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. The goal store is read through listGoals' own
 *    never-throwing listing; the merge ledger is one bounded tail read
 *    through readLedgerTail. Nothing is written and no network is
 *    touched; a read failure yields no items rather than throwing into
 *    discovery.
 *  - Only recorded merge stamps count. The merges-per-hour reading
 *    folds `merged` rows of <runs>/metrics/merge-events.jsonl — the
 *    same journal `phm fleet merge-latency` and the router outcome
 *    merge_queue join read — deduped to the earliest recorded `at` per
 *    repo#pr. Rows missing a usable `at` cannot be placed in either
 *    window and are excluded as unplaced; they are named in the item
 *    prompt as a lower-bound caveat, never silently folded in.
 *  - Both windows must be covered. The reading compares merges in the
 *    trailing hour against merges in the hour about a day earlier
 *    ([now-25h, now-24h)); the tail must reach back past now-25h or the
 *    baseline is unknown and no reading is produced — an unproven
 *    baseline is unknown, never a guessed zero. A truncated tail whose
 *    oldest recorded stamp still sits inside the horizon, or a journal
 *    younger than the horizon, both degrade to no reading.
 *  - Unknown stays unknown. open-dirty-prs has no server-side 24h
 *    baseline (the goals pane keeps its samples in browser
 *    localStorage), so no reading is supplied for it and goals bound
 *    only to that metric stay silent — bindGoalMetrics reports them
 *    'no reading yet', never a fabricated delta.
 *  - Fleet machinery only. The goals and the merge journal describe
 *    this install's fleet, so items emit only for the fleet's own
 *    repository (ashlrai/phantom or its bare phantom shorthand).
 *  - Dedup is downstream. The item id derives only from the goal id —
 *    never the counts or timestamps — so a refresh re-derives the same
 *    id and appendUserBacklogItems refreshes assertedAt while the drift
 *    holds, the same re-assert rhythm every evidence feeder runs.
 *  - Every emitted prompt keeps the evidence framing: the goal, the
 *    bound metric and both window counts are quoted only as recorded,
 *    the journal and the report command are named, and the usual
 *    no-change escape closes the brief.
 */
import { createHash } from 'node:crypto';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import {
  bindGoalMetrics,
  type GoalMetric,
  type GoalMetricId,
  type GoalRef,
  type MetricReading,
} from '../fleet/goal-metrics.js';
import { planGoalDriftIdeas, type DriftGoal, type GoalDriftIdea } from '../fleet/goal-drift-ideas.js';
import { parseLedgerTs } from '../metrics/loop.js';
import { defaultRouterRunsDir, readLedgerTail, type LedgerTailRead } from '../router/outcomes.js';
import { scrubSecrets } from '../util/scrub.js';
import { listGoals } from '../goals/store.js';

/** Merge ledger tail bound — merge-events.jsonl is a small per-PR journal; 4 MiB covers months of queue traffic. */
export const GOAL_DRIFT_MERGE_EVENTS_TAIL_BYTES = 4 * 1024 * 1024;
/** Items one call may emit; open goals are bounded but unbounded in principle. */
export const GOAL_DRIFT_MAX_ITEMS = 8;
const GOAL_DRIFT_ITEM_HARD_MAX = 25;
const HOUR = 3_600_000;
/** Current-value window: merges in the trailing hour — the same per-hour unit the goals pane's mergesLastHour reading uses. */
const VALUE_WINDOW_MS = HOUR;
/** Baseline window: the hour ending one day before now, so its start sits 25h back. */
const PREVIOUS_WINDOW_END_MS = 24 * HOUR;
const PREVIOUS_WINDOW_START_MS = 25 * HOUR;
/** Goal statuses still in play — the same open set the goals pane's openGoals keeps (done/archived are history). */
const OPEN_GOAL_STATUSES: ReadonlySet<string> = new Set(['planning', 'active', 'paused']);
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** Item-id cap mirrored from validBacklogItem's ID_RE ({0,119} after the first char). */
const MAX_ITEM_ID_CHARS = 120;

const MERGE_EVENTS_REPO_PATTERN = /^[\w.-]+\/[\w.-]+$/;

export interface GoalDriftItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Evaluation instant in ms (default Date.now()); both metric windows and goal-metric staleness key off it. */
  now?: number;
  /** Fleet runs dir; defaults to ASHLR_RUNS_DIR then ~/.ashlr-runs (same as the sibling outcome folds). */
  runsDir?: string;
  /** Explicit merge-events journal path; skips the runs-dir resolution when set (tests). */
  mergeEventsPath?: string;
  /** Open-goal listing (tests); defaults to listGoals filtered to the open statuses. */
  listOpenGoals?: () => ReadonlyArray<{ id: string; objective: string; status: string }>;
  /** Bounded tail reader (tests); defaults to readLedgerTail at GOAL_DRIFT_MERGE_EVENTS_TAIL_BYTES. */
  readTail?: (path: string) => Promise<LedgerTailRead>;
  /** Most items one call emits (default GOAL_DRIFT_MAX_ITEMS, hard-capped). */
  limit?: number;
}

/** The merge-velocity evidence one pass produced, for prompt honesty. */
export interface MergeVelocityEvidence {
  /** merges-per-hour MetricReading, or null when the journal could not prove both windows. */
  reading: MetricReading | null;
  /** Recorded `merged` rows whose repo#pr never got a usable `at` — excluded from both windows. */
  unplacedMerged: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Fold merge-events.jsonl text into distinct merged-PR stamps. Only rows
 * passing the same field contract the router outcome fold applies count:
 * `type === 'merged'`, a recorded `owner/name` repo, a positive-integer
 * `pr`, and — for the timed set — a parseable `at`. Untimed merged rows
 * still name their repo#pr so they can be reported as unplaced evidence
 * rather than silently dropped.
 */
function foldMergeStamps(text: string): { timed: Map<string, number>; untimed: Set<string> } {
  const timed = new Map<string, number>();
  const untimed = new Set<string>();
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    let row: unknown;
    try { row = JSON.parse(trimmed); } catch { continue; }
    if (!isRecord(row) || row['type'] !== 'merged') continue;
    const repo = row['repo'];
    const pr = row['pr'];
    if (typeof repo !== 'string' || !MERGE_EVENTS_REPO_PATTERN.test(repo) ||
        typeof pr !== 'number' || !Number.isSafeInteger(pr) || pr < 1) continue;
    const key = `${repo.toLowerCase()}#${pr}`;
    const atMs = parseLedgerTs(row['at']);
    if (atMs === null) { untimed.add(key); continue; }
    const prior = timed.get(key);
    if (prior === undefined || atMs < prior) timed.set(key, atMs);
  }
  // A PR with any timed merged row is placed; untimed echoes of it are not unplaced evidence.
  for (const key of timed.keys()) untimed.delete(key);
  return { timed, untimed };
}

/**
 * The merges-per-hour reading both goal windows need, or null when the
 * journal cannot prove them. Coverage requires at least one timestamped
 * row at or before the baseline horizon — rows append in time order, so
 * the oldest stamp approximates how far back the retained tail reaches.
 * A tail cut inside the horizon, an unreadable journal and a journal
 * younger than the horizon all degrade to null: the baseline stays
 * unknown rather than becoming a guessed zero.
 */
export async function mergeVelocityEvidence(
  path: string,
  now: number,
  readTail: (path: string) => Promise<LedgerTailRead> = (p) => readLedgerTail(p, GOAL_DRIFT_MERGE_EVENTS_TAIL_BYTES),
): Promise<MergeVelocityEvidence> {
  const empty = (unplacedMerged: number): MergeVelocityEvidence => ({ reading: null, unplacedMerged });
  let tail: LedgerTailRead;
  try { tail = await readTail(path); } catch { return empty(0); }
  if (tail.state !== 'read' || tail.text.trim() === '') return empty(0);
  const { timed, untimed } = foldMergeStamps(tail.text);
  const unplacedMerged = untimed.size;
  if (timed.size === 0) return empty(unplacedMerged);
  const horizon = now - PREVIOUS_WINDOW_START_MS;
  let oldest = Infinity;
  for (const atMs of timed.values()) if (atMs < oldest) oldest = atMs;
  if (oldest > horizon) return empty(unplacedMerged);
  let current = 0;
  let previous = 0;
  for (const atMs of timed.values()) {
    if (atMs <= now && atMs >= now - VALUE_WINDOW_MS) current++;
    else if (atMs < now - PREVIOUS_WINDOW_END_MS && atMs >= now - PREVIOUS_WINDOW_START_MS) previous++;
  }
  return {
    reading: { value: current, observedAt: now, previous24h: previous },
    unplacedMerged,
  };
}

function defaultOpenGoals(): Array<{ id: string; objective: string; status: string }> {
  try {
    return listGoals().filter((goal) => OPEN_GOAL_STATUSES.has(goal.status));
  } catch {
    return [];
  }
}

/** Ledger-recorded names are unbounded text; flatten, scrub and cap before use. */
function fieldText(value: string, max: number = 96): string {
  return scrubSecrets(value).replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, max);
}

const NO_CHANGE = 'If the window has rolled forward, merge velocity has recovered, the goal completed or was archived since, or the recorded merges trace to a bounded-tail edge or pinned ops machinery outside this repository — report no-change and name the evidence.';

const EVIDENCE = 'The evidence is metrics/merge-events.jsonl under the fleet runs directory (~/.ashlr-runs or $ASHLR_RUNS_DIR) — the merge queue\'s own event journal `phm fleet merge-latency` and the router outcome merge_queue join read — folded to distinct repo#pr merged stamps at their earliest recorded `at`. The value window counts merges in the trailing hour; the baseline counts merges in the hour ending 24 hours ago ([now-25h, now-24h)). The goal side is the conductor goal store (~/.ashlr/goals) bound to merges-per-hour by bindGoalMetrics (src/core/fleet/goal-metrics.ts), the same binding the Verse goals pane renders, and the drift verdict is planGoalDriftIdeas (src/core/fleet/goal-drift-ideas.ts).';

function goalDriftItemId(goalId: string): string {
  const plain = `goal-drift-${goalId}`;
  if (plain.length <= MAX_ITEM_ID_CHARS && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(plain)) return plain;
  return `goal-drift-${createHash('sha256').update(goalId).digest('hex').slice(0, 24)}`;
}

function driftItem(idea: GoalDriftIdea, goal: DriftGoal, metric: GoalMetric, evidence: MergeVelocityEvidence, repo: string): CloudBacklogItem {
  const objective = fieldText(goal.objective, 200);
  const goalId = fieldText(idea.goalId, 120);
  const metricId = metric.metric ?? 'unknown-metric';
  const valueText = metric.value === null ? 'unknown' : `${metric.value}${metric.unit}`;
  const previousCount = evidence.reading?.previous24h ?? null;
  const previousText = previousCount === null ? 'unknown' : `${previousCount}${metric.unit}`;
  const unplaced = evidence.unplacedMerged > 0
    ? ` ${evidence.unplacedMerged} recorded merge row(s) carried no usable timestamp and are excluded from both windows — the rates are lower bounds, not exact counts.`
    : '';
  const prompt = [
    `Phantom's conductor goal "${objective}" (id ${goalId}) is drifting: its bound metric ${metricId} reads ${valueText} versus ${previousText} about a day earlier — the recorded trend is worsening while the goal still asks for the outcome.`,
    '',
    `${EVIDENCE}${unplaced}`,
    '',
    `Find out why the recorded ${metricId} trend is falling and fix what lives in this repository's fleet machinery — the merge-queue path, the dispatch lanes feeding it, or the outcome capture that measures it. If the goal's objective does not actually track this metric (the objective-wording binding matched loosely), say so and report no-change. ` + NO_CHANGE,
  ].join('\n');
  return {
    id: goalDriftItemId(idea.goalId),
    title: fieldText(idea.title, MAX_TITLE_CHARS),
    prompt,
    area: 'goal-drift',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for conductor-goal drift: one item per open goal whose
 * bound merges-per-hour metric is live and falling against its recorded
 * day-ago baseline. Total: a withheld goal listing, an unreadable or
 * under-covered merge journal, another repository or any read failure
 * yields no items rather than throwing into discovery.
 */
export async function goalDriftBacklogItems(opts: GoalDriftItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    const target = repo.toLowerCase();
    if (target !== 'ashlrai/phantom' && target !== 'phantom') return [];
    const now = opts.now ?? Date.now();
    const goals = (opts.listOpenGoals ?? defaultOpenGoals)()
      .filter((goal) => OPEN_GOAL_STATUSES.has(goal.status))
      .map((goal) => ({ id: goal.id, objective: goal.objective }));
    if (goals.length === 0) return [];

    const runsDir = opts.runsDir ?? defaultRouterRunsDir();
    const journalPath = opts.mergeEventsPath ?? join(runsDir, 'metrics', 'merge-events.jsonl');
    const readTail = opts.readTail ?? ((path: string) => readLedgerTail(path, GOAL_DRIFT_MERGE_EVENTS_TAIL_BYTES));
    const evidence = await mergeVelocityEvidence(journalPath, now, readTail);

    const readings: Partial<Record<GoalMetricId, MetricReading>> = {};
    if (evidence.reading !== null) readings['merges-per-hour'] = evidence.reading;
    const goalRefs: GoalRef[] = goals.map((goal) => ({ id: goal.id, objective: goal.objective }));
    const bound = bindGoalMetrics(goalRefs, readings, now);
    const driftGoals: DriftGoal[] = goals.map((goal) => ({
      id: goal.id,
      objective: goal.objective,
      metric: bound[goal.id] ?? {
        metric: null, value: null, unit: '', delta24h: null, observedAt: null, state: 'unknown',
      },
    }));
    const ideas = planGoalDriftIdeas(driftGoals, [], now);
    if (ideas.length === 0) return [];

    const byId = new Map(driftGoals.map((goal) => [goal.id, goal]));
    const metricById = new Map<string, GoalMetric>();
    for (const [id, metric] of Object.entries(bound)) metricById.set(id, metric);
    const limit = Math.max(1, Math.min(opts.limit ?? GOAL_DRIFT_MAX_ITEMS, GOAL_DRIFT_ITEM_HARD_MAX));
    const items: CloudBacklogItem[] = [];
    for (const idea of ideas) {
      if (items.length >= limit) break;
      const goal = byId.get(idea.goalId);
      const metric = metricById.get(idea.goalId);
      if (!goal || !metric) continue;
      items.push(driftItem(idea, goal, metric, evidence, repo));
    }
    return items;
  } catch {
    return [];
  }
}
