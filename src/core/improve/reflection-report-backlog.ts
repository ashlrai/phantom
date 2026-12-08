/**
 * Reflection report snapshots → self-improvement backlog items.
 *
 * M26's reflection cycle (src/core/learn/reflect.ts) is the fleet's
 * own meta-analysis: runReflectionCycle scores the org's past
 * swarms/usage/genome into a deterministic ReflectionReport — success
 * rate, per-goal-category cost/success stats, clustered failure modes
 * (topFailures), week-over-week deltas and genome health — persists
 * one snapshot per run to ~/.ashlr/learn/reports/<generatedAt-ms>.json
 * (saveReport in src/core/learn/store.ts), distills playbooks from
 * recently-successful swarms, and feeds deriveTuning's suggestions
 * through harnessHypothesesFromTuning into recordHypotheses. The
 * daemon schedules it as the 'reflection' off-tick job
 * (src/core/daemon/loop.ts) every twentieth tick whenever
 * foundry.selfImprove === true — roughly one snapshot every hundred
 * minutes on the default 5-minute tick — and `ashlr reflect` writes
 * the same shape on demand.
 *
 * Until now the only readers of the snapshot stream were the writer
 * itself (loadPreviousReport diffs the newest snapshot for the next
 * report's week-over-week delta) and the test suite. deriveTuning
 * sees ONE report at a time: it emits a playbook suggestion for a
 * failure cluster at count >= 2 inside that report's window, a
 * playbook.category suggestion for a goal category under half success
 * (harnessHypothesesFromTuning turns it into a generic re-check prompt
 * hypothesis), a retry-cap suggestion only for categories that succeed
 * ~every time, a budget suggestion only for categories costing >= 1.75x
 * the fleet average, and a regression suggestion only when effectiveness
 * drops >= 10 points versus the prior snapshot. What a single snapshot
 * cannot name still produced no work: a failure mode that keeps
 * reappearing across snapshots — the per-report suggestion firing
 * again and again without fixing anything — a goal category that stays
 * under the floor across many snapshots after its generic prompt
 * hypothesis already ran, a fleet whose success rate sits low with a
 * flat delta, and a reflection pipeline that stopped persisting
 * entirely.
 *
 * reflectionReportBacklogItems carries the snapshot stream into
 * discoverBacklog:
 *
 *  - pipeline health (foundry.selfImprove === true only): the
 *    enabled-but-never-persisted state, a reports directory whose
 *    snapshots all fail validation, a newest snapshot stamped in the
 *    future beyond the sibling feeds' one-minute skew ceiling, and a
 *    newest snapshot older than the 7-day window each emit one item;
 *  - recurring failure modes: a topFailures key recorded in at least
 *    REFLECTION_MIN_REPORTS snapshots across REFLECTION_MIN_DAYS
 *    distinct UTC days inside the window, grouped per report `window`
 *    label so a manual `--since all` snapshot never mixes populations
 *    with the daemon's default-window stream, at a total recorded
 *    failure floor;
 *  - struggling goal categories: a goalCategories category recurring
 *    on the same bars whose LATEST snapshot still shows at least
 *    REFLECTION_CATEGORY_MIN_SWARMS swarms and a successRate under
 *    REFLECTION_CATEGORY_SUCCESS_FLOOR — sustained failure the
 *    per-snapshot playbook.category prompt hypothesis cannot resolve;
 *  - low fleet success: the newest in-window snapshot's terminal
 *    success rate under REFLECTION_SUCCESS_FLOOR at the
 *    REFLECTION_SUCCESS_MIN_TERMINAL sample floor — chronic badness a
 *    flat delta never triggers deriveTuning's regression heuristic
 *    for.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. The reports directory is read once through bounded
 *    readdir/statSync/readFileSync (file-count and per-file byte
 *    ceilings, JSON.parse, shape validation against the
 *    ReflectionReport contract); nothing is written and no network is
 *    touched. learnDir() resolves under os.homedir() — NOT
 *    $ASHLR_HOME — so the default path is ~/.ashlr/learn/reports on
 *    the real home, matching the writer exactly. A missing directory
 *    is a clean empty source; a directory with candidates but zero
 *    valid snapshots is the 'unreadable' state.
 *  - Snapshots are evidence, not a journal: generatedAt is the
 *    timestamp. Cell folding uses only snapshots stamped inside
 *    REFLECTION_WINDOW_MS of the clock with the one-minute
 *    future-skew ceiling — older snapshots are stale evidence (the
 *    'stale' signal covers the enabled case) and future-dated ones
 *    are corrupt. Hitting the file-read cap marks the fold truncated:
 *    recurrence counts are then stated as lower bounds.
 *  - Recurring means recorded. A cell emits only at the
 *    reports-days-total bars above — one snapshot's cluster is
 *    deriveTuning's per-report business, not this feed's.
 *  - Unknown stays unknown. Optional numeric fields that fail shape
 *    validation fold as null and prompts print 'unknown', never 0;
 *    malformed topFailures/goalCategories elements are skipped, never
 *    guessed; failure labels, category names and phase names are
 *    untrusted report text — scrubbed, flattened and capped before
 *    use; exampleSwarmIds are never emitted.
 *  - Fleet machinery only: the snapshot stream describes this
 *    install's own swarm history and carries no repo column, so items
 *    emit only when the backlog target's repository name is 'phantom',
 *    the same last-segment rule the sibling feeds apply. Dedup is
 *    downstream: item ids hash the cell identity (failure key /
 *    category / fixed machinery state) — never counts, rates or
 *    timestamps — so a refresh re-derives the same id while the cell
 *    stays degraded and a recovered stream simply stops re-adding.
 */
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import { loadConfigReadOnly } from '../config.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { scrubSecrets } from '../util/scrub.js';

/** Items one call may emit; cells are per failure mode / goal category plus a handful of machinery states. */
export const REFLECTION_BACKLOG_MAX_ITEMS = 8;
const REFLECTION_ITEM_HARD_MAX = 25;
/**
 * Evidence window: the sibling feeds' seven-day convention, applied to
 * each snapshot's generatedAt. The daemon cadence is roughly every
 * twentieth tick (~100 minutes on the default 5-minute tick), so a
 * week holds on the order of a hundred snapshots — the read cap below
 * covers it with headroom for manual `ashlr reflect` runs.
 */
export const REFLECTION_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
/**
 * Future-skew ceiling on generatedAt, the sibling feeds' one-minute
 * tolerance for same-host clock drift: a snapshot stamped further
 * ahead than the evaluation time is corrupt evidence.
 */
export const REFLECTION_FUTURE_SKEW_MS = 60_000;
/** Snapshot files one call may read, newest first by filename stem. */
export const REFLECTION_MAX_REPORT_FILES = 160;
/** Per-file byte ceiling; snapshots are bounded clusters, tens of KB at most. */
const REFLECTION_MAX_FILE_BYTES = 2 * 1024 * 1024;
/** Distinct in-window snapshots a recurrence cell needs before it means anything. */
export const REFLECTION_MIN_REPORTS = 4;
/** Distinct UTC days those snapshots must span. */
export const REFLECTION_MIN_DAYS = 3;
/** Total recorded failures a recurring mode must sum to across its snapshots. */
export const REFLECTION_FAILURE_TOTAL_MIN = 6;
/** Swarms a goal-category cell needs in its latest snapshot before its successRate means anything. */
export const REFLECTION_CATEGORY_MIN_SWARMS = 3;
/** Latest-snapshot category successRate below which the category is struggling. */
export const REFLECTION_CATEGORY_SUCCESS_FLOOR = 0.5;
/** Terminal swarms the fleet success-rate cell needs before the rate means anything. */
export const REFLECTION_SUCCESS_MIN_TERMINAL = 6;
/** Latest-snapshot terminal successRate below which the fleet itself is struggling. */
export const REFLECTION_SUCCESS_FLOOR = 0.5;
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** Report-recorded strings are unbounded text; flatten, scrub and cap before use. */
const FIELD_MAX = 96;
/** The fleet's own repository label: reflection evidence is this install's machinery, never another target's. */
const FLEET_REPO_NAME = 'phantom';

export interface ReflectionReportItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Reports directory override (default: ~/.ashlr/learn/reports — reportsDir() in src/core/learn/store.ts). */
  reportsDir?: string;
  /** Evidence window in ms (default REFLECTION_WINDOW_MS). */
  windowMs?: number;
  /** Most items one call emits (default REFLECTION_BACKLOG_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Clock anchoring the window and skew checks, ms epoch (default: now). */
  now?: number;
}

/** The repository name both vocabularies record: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

const sha = (value: string): string => createHash('sha256').update(value).digest('hex').slice(0, 16);

/** Report-recorded strings are untrusted text; flatten, scrub and cap before use. */
function fieldText(value: string | null | undefined, max = FIELD_MAX): string {
  if (value === null || value === undefined) return '';
  return scrubSecrets(value).replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, max);
}

const isNum = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const isObj = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const isStr = (value: unknown): value is string => typeof value === 'string';

// ---------------------------------------------------------------------------
// Snapshot shape — validated against the ReflectionReport contract
// ---------------------------------------------------------------------------

interface SnapshotFailure {
  key: string;
  label: string;
  count: number;
  phases: string[];
}

interface SnapshotCategory {
  category: string;
  swarms: number;
  avgCostUsd: number | null;
  avgTokens: number | null;
  successRate: number;
}

interface ReflectionSnapshot {
  generatedAtMs: number;
  /** UTC day key (YYYY-MM-DD) of generatedAt — the recurrence day unit. */
  dayKey: string;
  /** Report `window` label — recurrence groups never mix populations ('', 'all', '7d', ...). */
  windowKey: string;
  swarmsAnalyzed: number;
  swarmsDone: number;
  swarmsFailed: number;
  successRate: number;
  avgCostUsd: number | null;
  totalCostUsd: number | null;
  localShare: number | null;
  effectivenessPct: number | null;
  topFailures: SnapshotFailure[];
  goalCategories: SnapshotCategory[];
}

const MAX_SNAPSHOT_FAILURES = 16;
const MAX_SNAPSHOT_CATEGORIES = 16;
const MAX_SNAPSHOT_PHASES = 4;

/** Tolerant per-element readers: a malformed entry is skipped, never guessed. */
function parseFailures(value: unknown): SnapshotFailure[] {
  if (!Array.isArray(value)) return [];
  const out: SnapshotFailure[] = [];
  for (const entry of value.slice(0, MAX_SNAPSHOT_FAILURES)) {
    if (!isObj(entry)) continue;
    const key = entry['key'];
    const count = entry['count'];
    if (!isStr(key) || key.trim() === '' || !isNum(count) || count < 0) continue;
    const phases = Array.isArray(entry['phases'])
      ? entry['phases'].filter(isStr).slice(0, MAX_SNAPSHOT_PHASES)
      : [];
    out.push({
      key: key.slice(0, 160),
      label: isStr(entry['label']) ? entry['label'].slice(0, 200) : '',
      count,
      phases,
    });
  }
  return out;
}

function parseCategories(value: unknown): SnapshotCategory[] {
  if (!Array.isArray(value)) return [];
  const out: SnapshotCategory[] = [];
  for (const entry of value.slice(0, MAX_SNAPSHOT_CATEGORIES)) {
    if (!isObj(entry)) continue;
    const category = entry['category'];
    const swarms = entry['swarms'];
    const successRate = entry['successRate'];
    if (!isStr(category) || category.trim() === '' || !isNum(swarms) || swarms < 0 || !isNum(successRate) || successRate < 0 || successRate > 1) continue;
    out.push({
      category: category.slice(0, 80),
      swarms,
      avgCostUsd: isNum(entry['avgCostUsd']) ? entry['avgCostUsd'] : null,
      avgTokens: isNum(entry['avgTokens']) ? entry['avgTokens'] : null,
      successRate,
    });
  }
  return out;
}

/**
 * Parse one persisted snapshot. Returns null on any required-field
 * shape drift — the caller treats that exactly like an unreadable
 * file: the snapshot contributes nothing. Optional numeric fields
 * fold as null (unknown), and delta contributes only effectivenessPct.
 */
function parseSnapshot(value: unknown): ReflectionSnapshot | null {
  if (!isObj(value)) return null;
  const generatedAt = value['generatedAt'];
  const since = value['since'];
  const successRate = value['successRate'];
  const swarmsAnalyzed = value['swarmsAnalyzed'];
  const swarmsDone = value['swarmsDone'];
  const swarmsFailed = value['swarmsFailed'];
  if (!isStr(generatedAt) || !isStr(since)) return null;
  const generatedAtMs = Date.parse(generatedAt);
  if (Number.isNaN(generatedAtMs)) return null;
  if (!isNum(successRate) || successRate < 0 || successRate > 1) return null;
  if (!isNum(swarmsAnalyzed) || swarmsAnalyzed < 0
    || !isNum(swarmsDone) || swarmsDone < 0
    || !isNum(swarmsFailed) || swarmsFailed < 0) return null;
  // window is 'all' | an Nd label | null on the daemon path; anything
  // else is shape drift.
  const windowValue = value['window'];
  if (windowValue !== undefined && windowValue !== null && !isStr(windowValue)) return null;
  const delta = value['delta'];
  const effectivenessPct = isObj(delta) && isNum(delta['effectivenessPct']) ? delta['effectivenessPct'] : null;
  const windowKey = isStr(windowValue) && windowValue !== '' ? windowValue : '';
  return {
    generatedAtMs,
    dayKey: new Date(generatedAtMs).toISOString().slice(0, 10),
    windowKey,
    swarmsAnalyzed,
    swarmsDone,
    swarmsFailed,
    successRate,
    avgCostUsd: isNum(value['avgCostUsd']) ? value['avgCostUsd'] : null,
    totalCostUsd: isNum(value['totalCostUsd']) ? value['totalCostUsd'] : null,
    localShare: isNum(value['localShare']) ? value['localShare'] : null,
    effectivenessPct,
    topFailures: parseFailures(value['topFailures']),
    goalCategories: parseCategories(value['goalCategories']),
  };
}

// ---------------------------------------------------------------------------
// Bounded directory read
// ---------------------------------------------------------------------------

type ReportsRead =
  | { state: 'missing' }
  | {
      state: 'unreadable';
      /** .json candidates seen; -1 when the directory itself could not be listed. */
      candidates: number;
      corrupt: number;
    }
  | {
      state: 'ok';
      /** Valid snapshots, newest first by generatedAtMs. */
      reports: ReflectionSnapshot[];
      /** .json candidate files seen (after the read cap). */
      candidates: number;
      /** Candidates actually read (size + parse attempted). */
      read: number;
      /** Candidates that failed size/parse/shape validation. */
      corrupt: number;
      /** True when more candidates existed than the read cap allowed. */
      truncated: boolean;
    };

/**
 * Bounded read of the reports directory. Filename stems are epoch-ms
 * for every parseable generatedAt (reportStem in learn/store.ts), so
 * the descending name sort is newest-first; the read cap bounds I/O
 * and `truncated` marks folds whose evidence is a tail, not the whole
 * stream. Every failure mode collapses to 'missing' or 'unreadable' —
 * never a throw into discovery.
 */
function readReports(dir: string): ReportsRead {
  try {
    if (!existsSync(dir)) return { state: 'missing' };
    let names: string[];
    try {
      names = readdirSync(dir)
        .filter((f) => f.endsWith('.json'))
        .sort((a, b) => (a < b ? 1 : a > b ? -1 : 0));
    } catch {
      // The directory exists (existsSync passed) but cannot be listed —
      // permissions or I/O error. That is an unreadable source, not an
      // absent one: candidates is -1 so the signal can say so honestly.
      return { state: 'unreadable', candidates: -1, corrupt: 0 };
    }
    if (names.length === 0) return { state: 'missing' };
    const truncated = names.length > REFLECTION_MAX_REPORT_FILES;
    const candidates = names.slice(0, REFLECTION_MAX_REPORT_FILES);
    const reports: ReflectionSnapshot[] = [];
    let read = 0;
    let corrupt = 0;
    for (const name of candidates) {
      try {
        const path = join(dir, name);
        const stat = statSync(path);
        if (!stat.isFile() || stat.size > REFLECTION_MAX_FILE_BYTES) {
          corrupt += 1;
          continue;
        }
        read += 1;
        const snapshot = parseSnapshot(JSON.parse(readFileSync(path, 'utf8')));
        if (snapshot === null) {
          corrupt += 1;
          continue;
        }
        reports.push(snapshot);
      } catch {
        corrupt += 1;
      }
    }
    if (reports.length === 0) {
      return { state: 'unreadable', candidates: candidates.length, corrupt };
    }
    reports.sort((a, b) => b.generatedAtMs - a.generatedAtMs);
    return { state: 'ok', reports, candidates: candidates.length, read, corrupt, truncated };
  } catch {
    return { state: 'missing' };
  }
}

// ---------------------------------------------------------------------------
// Signals — one per emitted cell
// ---------------------------------------------------------------------------

type SignalKind =
  | 'flag-on-no-reports'
  | 'reports-unreadable'
  | 'report-future-dated'
  | 'report-stale'
  | 'success-rate-low'
  | 'failure-mode-recurring'
  | 'goal-category-struggling';

interface Signal {
  kind: SignalKind;
  /** Identity hashed into the item id for per-entity cells; '' for fixed machinery states. */
  identity: string;
  title: string;
  prompt: string;
}

const EVIDENCE = 'The evidence is ~/.ashlr/learn/reports/<generatedAt-ms>.json — one ReflectionReport snapshot per runReflectionCycle (src/core/learn/reflect.ts), persisted by saveReport (src/core/learn/store.ts). The daemon schedules the cycle as the \'reflection\' off-tick job (src/core/daemon/loop.ts) every twentieth tick whenever foundry.selfImprove === true — roughly one snapshot every hundred minutes on the default 5-minute tick — and `ashlr reflect` writes the same shape on demand. learnDir() resolves under os.homedir(), NOT $ASHLR_HOME. Each snapshot scores the org\'s own past swarms deterministically: successRate over terminal swarms, per-goal-category cost/token/success aggregates (classifyGoal buckets), topFailures clustered by normalized error signature or phase (clusterFailures, capped at 8 modes), a week-over-week delta versus the prior snapshot, and a genome-health summary. deriveTuning (src/core/learn/tuning.ts) converts single-report heuristics into harness hypotheses via harnessHypothesesFromTuning + recordHypotheses — it sees one snapshot at a time, so a chronically-failing goal category earns a per-snapshot re-check prompt hypothesis while a fleet stuck at a low success rate with a flat delta still has no heuristic.';

const NO_CHANGE = 'If the stream has refreshed to healthy snapshots (the newest generatedAt and cells are the current state), the flag was turned off, the window has rolled forward past the recorded evidence, the recurring cells trace to work that has since shipped or been retired, or the only missing piece is owner-side — report no-change and name the evidence.';

function flagOnNoReportsSignal(): Signal {
  return {
    kind: 'flag-on-no-reports',
    identity: '',
    title: 'Self-improvement reflection is enabled but has never persisted a report',
    prompt: [
      'Phantom\'s self-improvement flag is on but ~/.ashlr/learn/reports/ has no report snapshots — the reflection pipeline that scores the fleet\'s own swarm history has never landed a persist.',
      '',
      'foundry.selfImprove === true is set in the Phantom config, yet a bounded read of the reports directory found it missing or empty of .json candidates. runReflectionCycle (src/core/learn/reflect.ts) persists one ReflectionReport per cycle through saveReport (src/core/learn/store.ts), and the daemon schedules it as the \'reflection\' off-tick job (src/core/daemon/loop.ts) every twentieth tick on the same flag — so the missing stream means either the daemon has not run (off, metered budget spent, proposalOnly/dry-run activation), the every-20th-tick cadence has not yet come due since the flag flipped on, saveReport is failing (the learn dir unwritable — note learnDir() resolves under os.homedir(), not $ASHLR_HOME), or every cycle is dying before saveReport (buildReflection is deterministic and local, so a persistent pre-persist failure is itself the signal).',
      '',
      'What is in scope: check the daemon\'s last ticks and whether the \'reflection\' off-tick job ran, whether foundry.selfImprove was only recently enabled, whether ~/.ashlr/learn/ is writable and correctly located on the real home, and whether runReflectionCycle throws before reaching saveReport. If the flag was just turned on and the cadence has not ticked over yet — report no-change and name the evidence.',
      '',
      EVIDENCE,
      '',
      NO_CHANGE,
    ].join('\n'),
  };
}

function reportsUnreadableSignal(candidates: number): Signal {
  const unlistable = candidates < 0;
  return {
    kind: 'reports-unreadable',
    identity: '',
    title: unlistable
      ? 'Reflection reports directory exists but cannot be listed'
      : 'Reflection report snapshots exist but none validate as ReflectionReport',
    prompt: [
      unlistable
        ? '~/.ashlr/learn/reports/ exists but readdir failed — the snapshot stream cannot be read at all (permissions or I/O error).'
        : `~/.ashlr/learn/reports/ holds ${candidates} snapshot candidate(s) and every one failed validation — the writer and every reader disagree on shape, or the files are corrupt.`,
      '',
      `saveReport (src/core/learn/store.ts) persists JSON.stringify(report) atomically via tmp+rename, so a shape mismatch means either snapshots were truncated mid-write, hand-edited, written by a different/older build whose ReflectionReport contract drifted, or the fold's validation in src/core/improve/reflection-report-backlog.ts is stricter than the writer's. While foundry.selfImprove === true the next cycle writes a fresh snapshot — a still-all-corrupt directory after a refresh means the writer itself is producing unreadable output or the read path (permissions, size ceiling) is wrong.`,
      '',
      'What is in scope: reproduce by reading one snapshot directly and comparing its keys to the ReflectionReport interface in src/core/types/learning.ts; check whether saveReport\'s rename can leave partial JSON (it writes tmp then renames — a crash between leaves the .tmp, which readers skip, but a crash during writeFileSync can still truncate), whether the files predate a shape change, and whether the fold\'s parser is stricter than the writer\'s contract. If a fresh cycle has already persisted a valid snapshot — report no-change and name the evidence.',
      '',
      EVIDENCE,
      '',
      NO_CHANGE,
    ].join('\n'),
  };
}

function reportFutureDatedSignal(newestIso: string): Signal {
  return {
    kind: 'report-future-dated',
    identity: '',
    title: 'Newest reflection report is stamped in the future — clock or writer corruption',
    prompt: [
      `The newest ~/.ashlr/learn/reports/ snapshot is stamped ${newestIso} — beyond the one-minute future-skew ceiling — so its generatedAt cannot be trusted as evidence time.`,
      '',
      'saveReport names each file <generatedAt-ms>.json from report.generatedAt, and buildReflection stamps generatedAt = new Date().toISOString() at run time — a snapshot this far ahead means either the host clock jumped forward after the write, the file was written by a machine/clock that disagrees, or generatedAt was corrupted in transit. Future-dated snapshots are excluded from every cell fold; older in-window snapshots still count.',
      '',
      'What is in scope: check the host clock (timedatectl / Date) against real time, whether the file was restored from a backup or synced from another machine, and whether generatedAt is still minted from the wall clock in src/core/learn/reflect.ts. If the newest snapshot now sits inside the skew ceiling — report no-change and name the evidence.',
      '',
      EVIDENCE,
      '',
      NO_CHANGE,
    ].join('\n'),
  };
}

function reportStaleSignal(ageDays: number, newestIso: string): Signal {
  return {
    kind: 'report-stale',
    identity: '',
    title: `Latest reflection report is ${ageDays} day(s) old — the reflection job has not persisted since`,
    prompt: [
      `~/.ashlr/learn/reports/ was last written ${ageDays} day(s) ago (newest generatedAt ${newestIso}) while foundry.selfImprove === true — the every-20th-tick reflection job has not completed a persistable run since.`,
      '',
      'The daemon schedules runReflectionCycle (src/core/learn/reflect.ts) as the \'reflection\' off-tick job (src/core/daemon/loop.ts) every twentieth tick on the same flag, and saveReport persists on every completed cycle — including reports with zero analyzed swarms. A stream this old means either the daemon has not run (off, meteredUsdExhaustedForMaintenance, proposalOnlyActivation, dry-run), the off-tick budget keeps skipping or deadline-cutting the stage before saveReport, every cycle throws before persist, or the flag was off for the whole window and only recently re-enabled.',
      '',
      'What is in scope: check the daemon\'s last ticks and the \'reflection\' job\'s off-tick deadline (TICK_PHASE_REFLECTION_MS), whether listSwarms/collectUsageEvents/genomeHubHealth inside buildReflection are hanging or throwing past the deadline, and whether the flag history explains the gap. If the fleet was intentionally dormant for the whole window — report no-change and name the evidence.',
      '',
      EVIDENCE,
      '',
      NO_CHANGE,
    ].join('\n'),
  };
}

function successRateLowSignal(latest: ReflectionSnapshot): Signal {
  const terminal = latest.swarmsDone + latest.swarmsFailed;
  const pct = Math.round(latest.successRate * 100);
  const costText = latest.avgCostUsd === null ? 'unknown' : `$${latest.avgCostUsd.toFixed(4)}`;
  const localText = latest.localShare === null ? 'unknown' : `${Math.round(latest.localShare * 100)}%`;
  const effText = latest.effectivenessPct === null ? '' : ` The snapshot's week-over-week delta reads ${latest.effectivenessPct > 0 ? '+' : ''}${Math.round(latest.effectivenessPct)} effectiveness points versus the prior report.`;
  return {
    kind: 'success-rate-low',
    identity: '',
    title: `Latest reflection report: ${latest.swarmsDone}/${terminal} terminal swarms succeeded (${pct}%)`,
    prompt: [
      `Phantom's newest reflection snapshot (generated ${new Date(latest.generatedAtMs).toISOString()}, window '${latest.windowKey || 'default'}') scored ${latest.swarmsDone} done of ${terminal} terminal swarms — a ${pct}% success rate over ${latest.swarmsAnalyzed} analyzed — below the one-half floor.`,
      '',
      `successRate counts only terminal swarms (done / done+failed+aborted); in-flight statuses are excluded from the denominator by buildReflection. The snapshot averaged ${costText} per swarm with a ${localText} local token share.${effText}`,
      '',
      'deriveTuning has no heuristic for a fleet stuck low: it only suggests a routing/policy review when effectiveness drops >= 10 points versus the prior snapshot, so a persistently poor success rate with a flat or absent delta produces no hypothesis. This is the fleet\'s own measurement saying half or more of its terminal swarm work is failing.',
      '',
      'What is in scope: read the same snapshot\'s topFailures and goalCategories — the failure modes and losing categories it clusters are the leads; check whether the low rate is real failures versus accounting (swarm status transitions, aborted-vs-failed classification in src/core/learn/reflect.ts), whether dispatch is feeding swarms work they cannot finish (queue tiers, scope budgets, missing context), and whether a recent change correlates with the drop (the delta field compares against the prior snapshot). If the newest snapshot has since recovered above the floor — report no-change and name the evidence.',
      '',
      EVIDENCE,
      '',
      NO_CHANGE,
    ].join('\n'),
  };
}

interface FailureAggregate {
  key: string;
  label: string;
  phases: Set<string>;
  reports: ReflectionSnapshot[];
  occurrences: Map<number, SnapshotFailure>;
  totalCount: number;
}

function failureRecurringSignal(agg: FailureAggregate, groupSize: number, windowKey: string, truncated: boolean): Signal {
  const days = new Set(agg.reports.map((r) => r.dayKey));
  const latestReport = agg.reports.reduce((a, b) => (b.generatedAtMs > a.generatedAtMs ? b : a));
  const latest = agg.occurrences.get(latestReport.generatedAtMs)!;
  const label = fieldText(latest.label, 80) || fieldText(agg.key, 80) || 'unlabeled';
  const display = label.length > 60 ? `${label.slice(0, 59)}…` : label;
  const phases = [...agg.phases].slice(0, 3).map((p) => fieldText(p, 40)).filter(Boolean);
  const phaseText = phases.length > 0 ? `; most often in phase(s) ${phases.join(', ')}` : '';
  const windowText = windowKey === '' ? 'the daemon default window' : `window '${windowKey}'`;
  const bound = truncated ? ' at least' : '';
  return {
    kind: 'failure-mode-recurring',
    identity: `failure:${agg.key}`,
    title: `Reflection reports keep clustering failure: '${display}'`,
    prompt: [
      `Phantom's reflection snapshots keep clustering the same failure signature — '${fieldText(agg.key, 120)}' — in ${bound}${agg.reports.length} of ${groupSize} retained in-window snapshot(s) across ${days.size} distinct UTC day(s) (${windowText}), ${bound}${agg.totalCount} recorded failed task(s) in total (latest snapshot: ${latest.count}).`,
      '',
      `clusterFailures (src/core/learn/reflect.ts) buckets every failed swarm task by its normalized error string (or phase name when no error exists); topFailures surfaces the busiest clusters per snapshot. The label '${display}'${phaseText}. This feed groups by the report's window label, so only snapshots covering ${windowText} were compared — different --since populations never mix.`,
      '',
      'deriveTuning already emits a playbook.failure suggestion for this key whenever a single snapshot shows count >= 2, and the cycle records those as harness hypotheses — recurrence across snapshots means that per-report suggestion has now fired repeatedly and the failure persists anyway. A distilled playbook only helps if future agents hit the same error; a signature that survives playbooks and hypotheses usually maps to a concrete defect — a tool, gate, provider or prompt path that keeps producing this error — which is code work, not another suggestion.',
      '',
      'What is in scope: find which swarm tasks produce this error signature (the swarm store under ~/.ashlr/swarms — check src/core/swarm/store.ts for the task.error fields clusterFailures reads), identify the phase(s) it clusters in, check whether a playbook or open harness hypothesis already targets this key (src/core/learn/harness-registry.ts state.hypotheses, ids minted as tuning-<hash>), and determine whether the root cause is a fixable defect. If the signature has stopped appearing in the newest snapshots — report no-change and name the evidence.',
      '',
      EVIDENCE,
      '',
      NO_CHANGE,
    ].join('\n'),
  };
}

function categoryStrugglingSignal(agg: {
  category: string;
  reports: ReflectionSnapshot[];
  latest: SnapshotCategory;
}, groupSize: number, windowKey: string, truncated: boolean): Signal {
  const days = new Set(agg.reports.map((r) => r.dayKey));
  const cat = fieldText(agg.category, 60) || 'unlabeled';
  const display = cat.length > 50 ? `${cat.slice(0, 49)}…` : cat;
  const costText = agg.latest.avgCostUsd === null ? 'unknown' : `$${agg.latest.avgCostUsd.toFixed(4)}`;
  const tokenText = agg.latest.avgTokens === null ? 'unknown' : Math.round(agg.latest.avgTokens).toLocaleString('en-US');
  const windowText = windowKey === '' ? 'the daemon default window' : `window '${windowKey}'`;
  const bound = truncated ? ' at least' : '';
  const pct = Math.round(agg.latest.successRate * 100);
  return {
    kind: 'goal-category-struggling',
    identity: `category:${agg.category}`,
    title: `Reflection reports keep scoring '${display}' work below half success`,
    prompt: [
      `Phantom's reflection snapshots keep bucketing work into goal category '${agg.category}' — ${bound}${agg.reports.length} of ${groupSize} retained in-window snapshot(s) across ${days.size} distinct UTC day(s) (${windowText}) — and the latest snapshot still shows ${agg.latest.swarms} swarm(s) at a ${pct}% success rate (avg ${costText}/swarm, avg ${tokenText} tokens).`,
      '',
      `summarizeGoalCategories (src/core/learn/reflect.ts) buckets each analyzed swarm by classifyGoal — a keyword heuristic primed by Jev task-class labels — and records swarms, avgCostUsd, avgTokens and successRate per category. deriveTuning now emits a playbook.category.* suggestion for a losing category in a single snapshot, which harnessHypothesesFromTuning turns into a re-check prompt hypothesis — but that hypothesis is generic (it cannot see WHY the bucket fails), and this cell only fires after the category has stayed under the floor across ${REFLECTION_MIN_REPORTS}+ snapshots and ${REFLECTION_MIN_DAYS}+ days. A prompt overlay that has already had its held-out experiment — or that keeps failing to move a category this consistently — points at a defect a prompt cannot reach: routing, scope or a real bug in the work itself.`,
      '',
      'What is in scope: check what classifyGoal maps into this category (the keyword table in src/core/learn/reflect.ts plus the Jev-primed labels) and whether the bucket mixes heterogeneous work whose failures have different causes; cross-reference the same snapshots\' topFailures for the modes this category\'s swarms produce; check routing/tier assignment for this class of work (a category that needs frontier reasoning routed to a fast seat fails honestly); and check whether the category\'s scope or prompt contract sets it up to fail. If the newest snapshot shows the category recovered or the bucket was redefined — report no-change and name the evidence.',
      '',
      EVIDENCE,
      '',
      NO_CHANGE,
    ].join('\n'),
  };
}

// ---------------------------------------------------------------------------
// Public fold
// ---------------------------------------------------------------------------

/**
 * Backlog items for the reflection report stream on `repo`.
 * Total: another repository, a missing directory, an unreadable read or
 * any fold failure yields no items rather than throwing into discovery.
 */
export async function reflectionReportBacklogItems(
  opts: ReflectionReportItemsOptions,
): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const nowMs = opts.now ?? Date.now();
    const windowMs = opts.windowMs ?? REFLECTION_WINDOW_MS;
    const dir = opts.reportsDir ?? join(homedir(), '.ashlr', 'learn', 'reports');
    const read = readReports(dir);

    // The flag read is isolated: a config failure must not suppress cell
    // folding, and an unreadable config can never prove the flag is on.
    let selfImproveEnabled = false;
    try {
      selfImproveEnabled = (loadConfigReadOnly().foundry as Record<string, unknown> | undefined)?.['selfImprove'] === true;
    } catch {
      selfImproveEnabled = false;
    }

    const signals: Signal[] = [];
    let freshReports: ReflectionSnapshot[] = [];
    let newestMs: number | null = null;
    if (read.state === 'ok') {
      newestMs = read.reports[0]!.generatedAtMs;
      freshReports = read.reports.filter(
        (r) => r.generatedAtMs >= nowMs - windowMs && r.generatedAtMs <= nowMs + REFLECTION_FUTURE_SKEW_MS,
      );
    }

    if (selfImproveEnabled) {
      if (read.state === 'missing') {
        signals.push(flagOnNoReportsSignal());
      } else if (read.state === 'unreadable') {
        signals.push(reportsUnreadableSignal(read.candidates));
      } else if (newestMs !== null) {
        if (newestMs > nowMs + REFLECTION_FUTURE_SKEW_MS) {
          signals.push(reportFutureDatedSignal(new Date(newestMs).toISOString()));
        } else if (nowMs - newestMs > windowMs) {
          signals.push(reportStaleSignal(
            Math.max(1, Math.floor((nowMs - newestMs) / 86_400_000)),
            new Date(newestMs).toISOString(),
          ));
        }
      }
    }

    // Cell folding — fresh in-window snapshots only; grouped by window
    // label so different analysis populations never mix.
    if (freshReports.length > 0) {
      const latestFresh = freshReports[0]!;
      const terminal = latestFresh.swarmsDone + latestFresh.swarmsFailed;
      if (terminal >= REFLECTION_SUCCESS_MIN_TERMINAL && latestFresh.successRate < REFLECTION_SUCCESS_FLOOR) {
        signals.push(successRateLowSignal(latestFresh));
      }

      const byWindow = new Map<string, ReflectionSnapshot[]>();
      for (const report of freshReports) {
        const group = byWindow.get(report.windowKey) ?? [];
        group.push(report);
        byWindow.set(report.windowKey, group);
      }

      for (const [groupWindowKey, group] of byWindow) {
        const groupSize = group.length;
        const failureAgg = new Map<string, FailureAggregate>();
        for (const report of group) {
          for (const fm of report.topFailures) {
            let agg = failureAgg.get(fm.key);
            if (!agg) {
              agg = { key: fm.key, label: fm.label, phases: new Set(), reports: [], occurrences: new Map(), totalCount: 0 };
              failureAgg.set(fm.key, agg);
            }
            agg.reports.push(report);
            agg.occurrences.set(report.generatedAtMs, fm);
            agg.totalCount += fm.count;
            for (const phase of fm.phases) agg.phases.add(phase);
            if (fm.label && !agg.label) agg.label = fm.label;
          }
        }
        const recurringFailures = [...failureAgg.values()]
          .filter((agg) => {
            const days = new Set(agg.reports.map((r) => r.dayKey));
            return agg.reports.length >= REFLECTION_MIN_REPORTS
              && days.size >= REFLECTION_MIN_DAYS
              && agg.totalCount >= REFLECTION_FAILURE_TOTAL_MIN;
          })
          .sort((a, b) => b.totalCount - a.totalCount || a.key.localeCompare(b.key));
        for (const agg of recurringFailures) {
          signals.push(failureRecurringSignal(agg, groupSize, groupWindowKey, read.state === 'ok' && read.truncated));
        }

        const categoryAgg = new Map<string, { reports: ReflectionSnapshot[]; latest: SnapshotCategory; latestMs: number }>();
        for (const report of group) {
          for (const cat of report.goalCategories) {
            const existing = categoryAgg.get(cat.category);
            if (!existing) {
              categoryAgg.set(cat.category, { reports: [report], latest: cat, latestMs: report.generatedAtMs });
            } else {
              existing.reports.push(report);
              if (report.generatedAtMs >= existing.latestMs) {
                existing.latest = cat;
                existing.latestMs = report.generatedAtMs;
              }
            }
          }
        }
        const struggling = [...categoryAgg.values()]
          .filter((agg) => {
            const days = new Set(agg.reports.map((r) => r.dayKey));
            return agg.reports.length >= REFLECTION_MIN_REPORTS
              && days.size >= REFLECTION_MIN_DAYS
              && agg.latest.swarms >= REFLECTION_CATEGORY_MIN_SWARMS
              && agg.latest.successRate < REFLECTION_CATEGORY_SUCCESS_FLOOR;
          })
          .sort((a, b) => a.latest.successRate - b.latest.successRate || b.latest.swarms - a.latest.swarms || a.latest.category.localeCompare(b.latest.category));
        for (const agg of struggling) {
          signals.push(categoryStrugglingSignal({
            category: agg.latest.category,
            reports: agg.reports,
            latest: agg.latest,
          }, groupSize, groupWindowKey, read.state === 'ok' && read.truncated));
        }
      }
    }

    const limit = Math.max(1, Math.min(opts.limit ?? REFLECTION_BACKLOG_MAX_ITEMS, REFLECTION_ITEM_HARD_MAX));
    return signals.slice(0, limit).map((signal) => ({
      id: signal.identity === ''
        ? `reflection-${signal.kind}`
        : `reflection-${signal.kind}-${sha(signal.identity)}`,
      title: signal.title.slice(0, MAX_TITLE_CHARS),
      prompt: signal.prompt,
      area: 'reflection',
      priority: 3,
      ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
    }));
  } catch {
    return [];
  }
}
