/**
 * ~/.ashlr/ci-metrics.json daily turn-time evidence → self-improvement
 * backlog items.
 *
 * `computeDailyTtgS` (src/core/ci-metrics.ts) reads each fleet repo's
 * GitHub Actions `event=schedule` 'CI' runs on master, pairs every red
 * (failing) run to the next green (passing) one, and records the
 * seconds between their `completed_at` values as `daily_ttg_s` — null
 * when no pair was measured — plus `lastRedRunId`/`lastGreenRunId`, the
 * newest recorded run id of each kind. `mergeCiMetrics` folds each
 * fresh pass over the retained file (a repo the pass could not pair
 * keeps its saved pair only while the same last red run still stands)
 * and `syncCiMetrics` is the scheduled leg — the cloud tick's hourly
 * `ciMetrics` job, gated on the saved `generatedAt` stamp against
 * CI_METRICS_SYNC_MIN_AGE_MS (20 h) — while `phm ci-metrics` is the
 * manual verb. The file's declared `target_s` is 7200 s.
 *
 * Until now the file's only consumers were point-in-time surfaces:
 * the world model's `ci.repos` / `ci.medianDailyTtgSeconds` projection
 * (src/core/world/read.ts, src/core/world/project.ts) and the
 * `phm ci-metrics` report itself. A repo whose scheduled daily CI
 * keeps failing to return to green, a recovery that took days of
 * scheduled cycles, or a sync that stopped refreshing — leaving the
 * world model's ci fields and this feed reading frozen evidence —
 * never became work. ciMetricsBacklogItems folds the same document
 * into discoverBacklog.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. The document is read once through loadExistingMetrics —
 *    the writer's own capped private-file reader with its isCiMetrics
 *    contract check (1 MiB bound, v/generatedAt/target_s/repo-entry
 *    validation). A missing, unreadable, truncated or off-contract file
 *    yields null and no items; a fold failure yields no items rather
 *    than throwing into discovery. Nothing is written and no network
 *    is touched.
 *  - The file is a snapshot, not a journal: it keeps only the newest
 *    measured pair per repo, so "recurring" evidence is read as state,
 *    never interpolated into a fake history. daily_ttg_s describes the
 *    newest COMPLETED red→green pair — a red still awaiting its green
 *    leaves the previous pair's figure standing, and the prompts quote
 *    lastRedRunId/lastGreenRunId beside it rather than claiming the
 *    pending red's wait.
 *  - Cells:
 *      recovery-absent — daily_ttg_s null while lastRedRunId is set:
 *        red schedule runs are recorded but no green ever completed
 *        after a red in the fetched history, so the file records zero
 *        measured recoveries for that repo. lastRedRunId null alongside
 *        (no reds recorded — all-green or no runs, indistinguishable)
 *        emits nothing.
 *      ttg-slow — a measured daily_ttg_s past CI_METRICS_TTG_SLOW_S
 *        (24 h). The file's own target_s (7200 s) sits below what the
 *        schedule cadence can physically produce — pairs cannot
 *        complete faster than one cron interval — so the operative bar
 *        is a full day: at a 6-hourly schedule that is roughly four
 *        consecutive red cycles. The prompt quotes the recorded seconds
 *        and names target_s without treating it as the bar.
 *      metrics-stale — the document's generatedAt is older than
 *        CI_METRICS_STALE_MS (the 20 h sync floor plus hourly-tick
 *        slack) or dated beyond the future-skew bound: the evidence is
 *        frozen, so per-repo cells stay quiet and only the stale item
 *        emits — a frozen file cannot evidence a current repo state,
 *        the same bar the scorecard-trend feed keeps.
 *  - Fleet scope. Entries fold only when the repo's last path segment
 *    names a current FLEET_REPOS member — mergeCiMetrics retains rows
 *    for repos a fresh pass never covered, so a repo removed from the
 *    fleet would otherwise keep emitting forever. And every item emits
 *    only for the fleet's own repository (the phantom target), since
 *    the document describes this install's fleet CI.
 *  - Stable hashed ids (kind + repo, never counts or timestamps) so
 *    appendUserBacklogItems dedupes refreshes; at most
 *    CI_METRICS_BACKLOG_MAX_ITEMS items per call, hard-capped.
 */

import { createHash } from 'node:crypto';
import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import {
  CI_METRICS_SYNC_MIN_AGE_MS,
  loadExistingMetrics,
  type CiMetricEntry,
  type CiMetrics,
} from '../ci-metrics.js';
import { FLEET_REPOS } from '../portfolio/restock-lint.js';

const FLEET_REPO_NAME = 'phantom';
const MAX_TITLE_CHARS = 200;
const MAX_REPO_CHARS = 120;

/** Per-call item bound; the hard cap mirrors the sibling feeds' ceiling. */
export const CI_METRICS_BACKLOG_MAX_ITEMS = 8;
export const CI_METRICS_ITEM_HARD_MAX = 25;

/**
 * The slow-recovery bar in seconds. The schedule cadence bounds the
 * smallest possible pair at one cron interval, and the file's own
 * target_s (7200 s) sits below that floor — so the bar is a full day:
 * roughly four consecutive red cycles at a 6-hourly schedule.
 */
export const CI_METRICS_TTG_SLOW_S = 24 * 60 * 60;

/**
 * Freshness bound for the document's generatedAt: the sync's own
 * refresh floor (CI_METRICS_SYNC_MIN_AGE_MS, 20 h) plus slack for the
 * hourly cloud tick and compute time. Older — or future-dated beyond
 * the skew bound — means the evidence is frozen.
 */
export const CI_METRICS_STALE_MS = CI_METRICS_SYNC_MIN_AGE_MS + 10 * 60 * 60 * 1000;
export const CI_METRICS_FUTURE_SKEW_MS = 5 * 60 * 1000;

const NO_CHANGE = 'If the file has rolled forward — a fresh generatedAt, the repo\'s newest pair measured under the bar or a green finally recorded after its reds, the sync writing again, or the repo left the fleet — the newest read holds none of the firing signals, report no-change and name the evidence.';

const EVIDENCE = 'The evidence is ~/.ashlr/ci-metrics.json under the OS home ($ASHLR_HOME when absolute, else ~/.ashlr): one CiMetrics document {v:1, generatedAt, target_s, repos{repo:{repo, daily_ttg_s, lastRedRunId, lastGreenRunId}}} — computeDailyTtgS (src/core/ci-metrics.ts) pairs each fleet repo\'s red \'CI\' event=schedule runs on master to the next green one and records the seconds between their completed_at values as daily_ttg_s (null when no pair was measured), mergeCiMetrics folds each fresh pass over the retained file, and syncCiMetrics is the scheduled leg — the cloud tick\'s hourly ciMetrics job gated on the saved generatedAt stamp against CI_METRICS_SYNC_MIN_AGE_MS (20 h) — while `phm ci-metrics` is the manual verb that prints the same document. Until this feed the file\'s only consumers were point-in-time surfaces — the world model\'s ci.repos / ci.medianDailyTtgSeconds projection (src/core/world/read.ts, src/core/world/project.ts) — so a repo whose scheduled daily CI keeps failing to recover to green, a recovery that took days of cycles, or a sync that stopped refreshing never became work.';

/** The repository name both vocabularies record: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

const sha = (value: string): string => createHash('sha256').update(value).digest('hex').slice(0, 16);

function clip(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
}

function ageText(ageMs: number): string {
  const magnitude = Math.abs(ageMs);
  const minutes = Math.round(magnitude / 60_000);
  if (minutes < 1) return 'under a minute';
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? '' : 's'}`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest === 0 ? `${hours} hour${hours === 1 ? '' : 's'}` : `${hours}h ${rest}m`;
}

function durationText(seconds: number): string {
  const hours = seconds / 3600;
  return hours >= 48 ? `${(seconds / 86_400).toFixed(1)} days` : `${hours.toFixed(1)} hours`;
}

export type CiMetricsCell =
  | { kind: 'recovery-absent'; repo: string; entry: CiMetricEntry }
  | { kind: 'ttg-slow'; repo: string; entry: CiMetricEntry }
  | { kind: 'metrics-stale'; generatedAt: string; ageMs: number };

/**
 * Fold one validated CiMetrics document into cells. Pure: the caller
 * supplies the clock. A document whose generatedAt cannot prove
 * freshness — older than CI_METRICS_STALE_MS or future-dated beyond
 * CI_METRICS_FUTURE_SKEW_MS — yields only the metrics-stale cell,
 * since frozen evidence cannot support a current per-repo claim.
 */
export function foldCiMetricsCells(metrics: CiMetrics, nowMs: number): CiMetricsCell[] {
  const stampMs = Date.parse(metrics.generatedAt);
  const ageMs = nowMs - stampMs;
  if (!(ageMs <= CI_METRICS_STALE_MS && ageMs >= -CI_METRICS_FUTURE_SKEW_MS)) {
    return [{ kind: 'metrics-stale', generatedAt: metrics.generatedAt, ageMs }];
  }
  const fleet = new Set<string>(FLEET_REPOS);
  const cells: CiMetricsCell[] = [];
  const entries = Object.values(metrics.repos).sort((a, b) => a.repo.localeCompare(b.repo));
  for (const entry of entries) {
    if (!fleet.has(fleetRepoName(entry.repo))) continue;
    if (entry.daily_ttg_s === null) {
      if (entry.lastRedRunId !== null) cells.push({ kind: 'recovery-absent', repo: entry.repo, entry });
    } else if (entry.daily_ttg_s > CI_METRICS_TTG_SLOW_S) {
      cells.push({ kind: 'ttg-slow', repo: entry.repo, entry });
    }
  }
  return cells;
}

function recoveryAbsentPrompt(metrics: CiMetrics, cell: Extract<CiMetricsCell, { kind: 'recovery-absent' }>): string {
  const { entry } = cell;
  const repo = clip(cell.repo, MAX_REPO_CHARS);
  return [
    `Phantom's fleet repo ${repo} has recorded failing daily CI schedule runs but no measured return to green — the self-improvement work this backlog exists for.`,
    '',
    `The CI metrics file records ${repo} with daily_ttg_s null — in the fetched schedule-run history no green 'CI' run ever completed after a red one, so the file holds zero measured recoveries for this repo — while lastRedRunId ${entry.lastRedRunId} records at least one red run on master (lastGreenRunId ${entry.lastGreenRunId ?? 'none recorded'}). The document was generated ${metrics.generatedAt} with target_s ${metrics.target_s}.`,
    '',
    'computeDailyTtgS pairs each red schedule run to the next green one and keeps the newest pair\'s seconds as daily_ttg_s; a null reading means every fetched red is still awaiting its green — master\'s scheduled CI has not been observed back to green inside the fetched history. That is the fleet\'s own recorded verdict that this repo\'s CI health is broken — evidence for CI baseline analysis, flake triage and router weights that until now only fed the world model\'s median.',
    '',
    EVIDENCE,
    '',
    `Find why ${repo}'s scheduled CI stays red: \`phm ci baseline --json\` groups the repo's fresh check failures (docs/CI-BASELINE.md), \`gh run list --repo ${repo} --event schedule\` shows the run history the metric paired over, and the ci-rerun journal plus metrics/jobs.jsonl carry what the fleet already tried. Check whether the reds concentrate on one check (a real regression, a flake class, or a broken lane) and whether greens are outrun by new reds before they land. Fix what lives in this repository — a CI config, a flaky test, a lane assignment — and leave pinned ops machinery and owner-side state alone. If the repo's schedule runs are green again on GitHub but the file still reads null, the sync or the pairing logic is the suspect — ` + NO_CHANGE,
  ].join('\n');
}

function ttgSlowPrompt(metrics: CiMetrics, cell: Extract<CiMetricsCell, { kind: 'ttg-slow' }>): string {
  const { entry } = cell;
  const repo = clip(cell.repo, MAX_REPO_CHARS);
  const seconds = entry.daily_ttg_s!;
  return [
    `Phantom's fleet repo ${repo} took ${durationText(seconds)} to recover its daily CI from red back to green — the self-improvement work this backlog exists for.`,
    '',
    `The CI metrics file records ${repo}'s newest measured red→green pair at daily_ttg_s ${seconds}s (${durationText(seconds)}) — the seconds between the red run's completed_at and the next green run's completed_at — with lastRedRunId ${entry.lastRedRunId ?? 'none'} and lastGreenRunId ${entry.lastGreenRunId ?? 'none recorded'}. The document was generated ${metrics.generatedAt} with target_s ${metrics.target_s}.`,
    '',
    `The file's own target_s (${metrics.target_s}s) sits below what the schedule cadence can physically produce — pairs cannot complete faster than one cron interval — so it is not the operative bar; this item fires past a full day, roughly four consecutive red cycles at a 6-hourly schedule. Check the repo's own workflow cron before assuming the same cadence. daily_ttg_s describes the newest COMPLETED pair: a red still awaiting its green leaves this figure standing, so compare lastRedRunId against lastGreenRunId before reading the wait as current. A recovery this slow means master sat red across many scheduled cycles — the fleet's own recorded verdict that this repo's CI health lags — evidence for CI baseline analysis and flake triage that until now only fed the world model's median.`,
    '',
    EVIDENCE,
    '',
    `Find what kept ${repo}'s master red across the recorded window: \`phm ci baseline --json\` groups the repo's fresh check failures (docs/CI-BASELINE.md), \`gh run list --repo ${repo} --event schedule\` shows which scheduled runs stayed red and which finally went green, and the ci-rerun journal plus metrics/jobs.jsonl carry the fleet's flake classifications and rerun verdicts for the same period. Check whether the delay was one stubborn failure class (a real regression or a flake the rerun loop could not clear), serial re-reds from new breakage landing before the last fix verified, or queue/capacity starvation slowing the fix-forward path. Fix what lives in this repository — a CI config, a flaky test, a lane assignment — and leave pinned ops machinery and owner-side state alone. If the newest pair already measured under the bar, the figure rolls forward on the next sync — ` + NO_CHANGE,
  ].join('\n');
}

function metricsStalePrompt(cell: Extract<CiMetricsCell, { kind: 'metrics-stale' }>): string {
  const direction = cell.ageMs < 0
    ? `is dated ${ageText(cell.ageMs)} in the future — beyond the ${Math.round(CI_METRICS_FUTURE_SKEW_MS / 60_000)}-minute clock-skew bound`
    : `is ${ageText(cell.ageMs)} old — past the sync's own ${Math.round(CI_METRICS_SYNC_MIN_AGE_MS / 3_600_000)}-hour refresh floor plus hourly-tick slack`;
  return [
    `Phantom's CI turn-time evidence is frozen — ${direction} — so every repo reading in it is stale and this feed's per-repo cells stay quiet until it refreshes.`,
    '',
    `The CI metrics file's generatedAt ${cell.generatedAt} ${direction}. syncCiMetrics (src/core/ci-metrics.ts) refreshes the document on the cloud tick's hourly ciMetrics job — each pass gated on the saved stamp being at least CI_METRICS_SYNC_MIN_AGE_MS (20 h) old — and \`phm ci-metrics\` is the manual verb; both write through the same mergeCiMetrics/saveMetrics path.`,
    '',
    'A frozen file means the world model\'s ci.repos / ci.medianDailyTtgSeconds fields (src/core/world/read.ts, src/core/world/project.ts) keep grading repos on dead evidence, and this feed cannot honestly say whether any repo\'s daily CI recovered or stayed red since the stamp — the per-repo cells deliberately emit nothing on stale evidence. Find which leg stalled: whether the cloud tick is running at all (the tick\'s own liveness folds own a dead scheduler), whether syncCiMetrics is being skipped or failing (its result carries reason metrics-unreadable/compute-failed/write-failed and the tick logs each distinct error once), or whether the file is being written but with a wrong clock. If the fleet deliberately runs without the cloud tick, the manual `phm ci-metrics` verb is the refresh path — run it and confirm generatedAt advances. ' + NO_CHANGE,
    '',
    EVIDENCE,
  ].join('\n');
}

function toItem(cell: CiMetricsCell, metrics: CiMetrics, repo: string): CloudBacklogItem {
  const base: Pick<CloudBacklogItem, 'area' | 'priority' | 'repo'> = {
    area: 'ci-metrics',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
  if (cell.kind === 'metrics-stale') {
    return {
      ...base,
      id: 'ci-metrics-stale',
      title: 'CI turn-time metrics are stale — repo readings are frozen'.slice(0, MAX_TITLE_CHARS),
      prompt: metricsStalePrompt(cell),
    };
  }
  const name = clip(cell.repo, MAX_REPO_CHARS);
  if (cell.kind === 'recovery-absent') {
    return {
      ...base,
      id: `ci-metrics-recovery-absent-${sha(`ci-metrics:recovery-absent:${cell.repo}`)}`,
      title: `Fleet repo ${name} has daily-CI reds but no measured recovery to green`.slice(0, MAX_TITLE_CHARS),
      prompt: recoveryAbsentPrompt(metrics, cell),
    };
  }
  return {
    ...base,
    id: `ci-metrics-ttg-slow-${sha(`ci-metrics:ttg-slow:${cell.repo}`)}`,
    title: `Fleet repo ${name} took over a day to recover daily CI to green`.slice(0, MAX_TITLE_CHARS),
    prompt: ttgSlowPrompt(metrics, cell),
  };
}

/**
 * Backlog items for the CI metrics document's degraded records. Total:
 * another repository, a failed read or any internal error yields no
 * items rather than throwing into discovery.
 */
export async function ciMetricsBacklogItems(opts: {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Document read override (default: loadExistingMetrics — the writer's own capped reader). */
  load?: () => Promise<CiMetrics | null>;
  /** Clock anchoring the freshness bound (default: now). */
  now?: Date;
  /** Most items one call emits (default CI_METRICS_BACKLOG_MAX_ITEMS, hard-capped). */
  limit?: number;
}): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const nowMs = (opts.now ?? new Date()).getTime();
    const metrics = await (opts.load ?? loadExistingMetrics)();
    if (metrics === null) return [];
    const cells = foldCiMetricsCells(metrics, nowMs);
    const limit = Math.max(1, Math.min(opts.limit ?? CI_METRICS_BACKLOG_MAX_ITEMS, CI_METRICS_ITEM_HARD_MAX));
    return cells.slice(0, limit).map((cell) => toItem(cell, metrics, repo));
  } catch {
    return [];
  }
}
