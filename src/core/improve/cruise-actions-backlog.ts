/**
 * Cruise enforcement-action journal → self-improvement backlog items.
 *
 * The ops-side cruise package (~/.ashlr-runs/bin/cruise-pkg — pinned
 * machinery, not this repository) runs its watchdog on the same tick
 * cadence as its shadow controller. When the host sets CRUISE_RSS_APPLY
 * (and no KILL file exists), each tick's runner takes the watchdog's
 * job_caps kill plan — at most one job per tick — and calls kill_group:
 * SIGTERM to the job's registered process group, a bounded grace wait,
 * then SIGKILL if the group is still alive. It also SIGCHLDs parents of
 * zombie processes inside the fleet's live job groups. Every one of
 * those enforcement steps appends one record to
 * <runs>/metrics/cruise-actions.jsonl — {event, job|ppid/pid, pgid, ts}
 * with ts in epoch seconds — the only journal that records what the
 * watchdog actually DID, as opposed to cruise-shadow.jsonl's would-do
 * verdicts and cruise-alerts.jsonl's runaway-daemon tripwires.
 *
 * The gap this feed covers: the journal had no reader at all. The two
 * sibling folds read the controller's shadow zone samples and the
 * watchdog's alert-only tripwires, so a host whose enforcement kept
 * firing — jobs repeatedly blown through their learned per-lane RSS
 * caps, kills that had to escalate to SIGKILL, kill attempts the
 * watchdog was denied permission for, or fleet job groups that kept
 * accumulating zombie children — never became work even though every
 * row is measured evidence about this install's memory posture and
 * process hygiene. cruiseActionsBacklogItems carries the journal into
 * discoverBacklog so `phm improve discover` and the scheduler's
 * autoDiscover queue the recurring cells like the sibling
 * fleet-evidence sources.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. The journal is read once through readLedgerTail's
 *    bounded no-follow tail; records are validated by their own
 *    fields — a closed event vocabulary, the producer's job-id shape
 *    for rss_kill_* rows, sane process ids for zombie_sigchld rows and
 *    an in-window epoch-seconds timestamp — and nothing is written
 *    and no process, file tree or network is touched. A missing,
 *    unreadable or non-file journal yields no items (the journal only
 *    exists while CRUISE_RSS_APPLY enforcement is on; its absence is
 *    unknown, never a guessed tally); a truncated tail still folds
 *    the retained records with the prompts stating the counts as
 *    lower bounds.
 *  - Every row is already an enforcement outcome: the watchdog's own
 *    sustain logic decided the job was over cap before kill_group
 *    ran, so there is no healthy class to filter — recurrence is what
 *    separates a chronic condition from a one-off spike.
 *  - Recurring means acting across days: a cell emits only at
 *    CRUISE_ACTIONS_MIN_ACTIONS records across CRUISE_ACTIONS_MIN_DAYS
 *    distinct UTC days inside the window, so one bad afternoon never
 *    queues a session.
 *  - The evidence carries no repository dimension — it describes this
 *    install's host and fleet. Items therefore emit only when the
 *    backlog target's repository name is 'phantom', the same
 *    last-segment rule the sibling fleet-evidence sources apply.
 *  - rss_kill_term and rss_kill_kill are phases of one enforcement:
 *    a job that dies on SIGTERM logs only rss_kill_term, one that
 *    survives the grace window logs both. The cells therefore count
 *    raw records per event kind and say so — the kill cell's count
 *    is the escalation subset, never a second enforcement.
 *  - Job ids are the producer's own queue identifiers (JID-shaped,
 *    never free text) and are quoted in prompts bounded to the three
 *    most frequent per cell; pgids and pids are counted, never
 *    listed.
 *  - Dedup is downstream. The item id embeds a stable hash of the
 *    event kind only — never counts, jobs, pids or timestamps — so a
 *    refresh re-derives the same id and appendUserBacklogItems adds
 *    only what is new; a host that recovers simply stops re-adding.
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { readLedgerTail } from '../router/outcomes.js';

/** Items one call may emit; cells are bounded by the journal's closed four-event vocabulary. */
export const CRUISE_ACTIONS_MAX_ITEMS = 4;
const CRUISE_ACTIONS_ITEM_HARD_MAX = 8;
/** A cell emits only at this many in-window action records... */
export const CRUISE_ACTIONS_MIN_ACTIONS = 3;
/** ...across at least this many distinct UTC days. */
export const CRUISE_ACTIONS_MIN_DAYS = 2;
/** Evidence window: the sibling fleet-evidence convention. */
export const CRUISE_ACTIONS_WINDOW_HOURS = 168;
/** Newest-bytes bound on the action journal; a record is ~120-200 bytes so this covers the whole window at any plausible enforcement rate. */
const CRUISE_ACTIONS_TAIL_BYTES = 8 * 1024 * 1024;
/** Journal path under the runs root: metrics/cruise-actions.jsonl, the writer's own location. */
const CRUISE_ACTIONS_JOURNAL_RELATIVE = join('metrics', 'cruise-actions.jsonl');
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** The fleet's own repository label: action evidence is this install's host and fleet, never another target's. */
const FLEET_REPO_NAME = 'phantom';
/** Five-minute future skew tolerance for clock drift between the writer's host and the reader, matching the sibling folds. */
const FUTURE_SKEW_MS = 5 * 60 * 1000;
/**
 * The producer's job-id contract (runner.py JID): queue/run/<job>.pgid
 * names become the record's `job` field. Anything outside this shape is
 * foreign and the row is skipped.
 */
const JOB_ID_RE = /^[A-Za-z0-9._-]{1,120}$/;
/** Most frequent job ids quoted per cell — enough to name the recurring offenders without flooding the prompt. */
const TOP_JOBS_MAX = 3;

/** The closed event vocabulary runner.py's enforcement block writes. */
export const CRUISE_ACTION_EVENTS = ['rss_kill_term', 'rss_kill_kill', 'rss_kill_eperm', 'zombie_sigchld'] as const;
export type CruiseActionEvent = (typeof CRUISE_ACTION_EVENTS)[number];

const EVENT_SET: ReadonlySet<string> = new Set(CRUISE_ACTION_EVENTS);
/** Events that carry the producer's job id; zombie_sigchld carries process ids instead. */
const JOB_EVENTS: ReadonlySet<string> = new Set(['rss_kill_term', 'rss_kill_kill', 'rss_kill_eperm']);

/** One validated action record. */
export interface CruiseActionSample {
  atMs: number;
  event: CruiseActionEvent;
  /** Job id for rss_kill_* rows (JID-shaped); null for zombie_sigchld. */
  job: string | null;
  /** Process-group id for rss_kill_* rows when the row carried a sane one. */
  pgid: number | null;
  /** Zombie pid for zombie_sigchld rows when sane; null otherwise. */
  pid: number | null;
  /** Zombie's parent pid for zombie_sigchld rows when sane; null otherwise. */
  ppid: number | null;
}

/** One event-kind cell: the recurring enforcement identity. */
export interface CruiseActionCell {
  event: CruiseActionEvent;
  /** In-window action records folded into the cell. */
  actions: number;
  /** Distinct UTC days the actions fall on. */
  days: number;
  /** Distinct job ids (rss_kill_*) or distinct parent pids (zombie_sigchld) seen acting; rows without a usable id add nothing. */
  entities: number;
  /** Most frequent job ids for rss_kill_* cells, bounded; empty for zombie_sigchld. */
  topJobs: Array<{ job: string; count: number }>;
  /** ISO bounds of the cell's actions; null when none carried a usable timestamp (cannot happen — actions require one). */
  firstSeen: string | null;
  lastSeen: string | null;
  /** True when the journal's bounded tail cut older records: counts are a lower bound. */
  lowerBound: boolean;
}

/** The repository name the fleet machinery records: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

const positiveInt = (value: unknown): number | null =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null;

/**
 * The producer stamps each action with epoch seconds (a float, as
 * `dict(d, ts=now)` serializes time.time()). Accept only that contract:
 * a finite positive number whose millisecond form lands in range.
 * Strings, ISO text and absurd magnitudes are not this journal's
 * dialect and stay unparsed.
 */
function actionTsMs(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null;
  const ms = value * 1000;
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Pure: validate one action-journal tail into action samples. A record
 * counts only under the producer's contract — a closed-vocabulary
 * event, an in-window epoch-seconds timestamp, a JID-shaped `job` on
 * rss_kill_* rows, and a sane `pid` on zombie_sigchld rows. Other
 * event names, foreign shapes, untimestamped and future-stamped
 * records and shapeless rows are all skipped, never guessed.
 */
export function parseCruiseActions(text: string, cutoffMs: number, nowMs: number): CruiseActionSample[] {
  const samples: CruiseActionSample[] = [];
  const horizon = nowMs + FUTURE_SKEW_MS;
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    // Cheap prefilter: every valid record names one of the four events.
    if (!CRUISE_ACTION_EVENTS.some((event) => line.includes(`"${event}"`))) continue;
    let row: unknown;
    try { row = JSON.parse(line); } catch { continue; }
    if (row === null || typeof row !== 'object' || Array.isArray(row)) continue;
    const r = row as Record<string, unknown>;
    const rawEvent = r['event'];
    const event = typeof rawEvent === 'string' && EVENT_SET.has(rawEvent) ? rawEvent as CruiseActionEvent : null;
    if (event === null) continue;
    const atMs = actionTsMs(r['ts']);
    if (atMs === null || atMs > horizon || atMs < cutoffMs) continue;
    let job: string | null = null;
    let pgid: number | null = null;
    let pid: number | null = null;
    let ppid: number | null = null;
    if (JOB_EVENTS.has(event)) {
      const raw = r['job'];
      if (typeof raw !== 'string' || !JOB_ID_RE.test(raw)) continue;
      job = raw;
      pgid = positiveInt(r['pgid']);
    } else {
      pid = positiveInt(r['pid']);
      if (pid === null) continue;
      ppid = positiveInt(r['ppid']);
    }
    samples.push({ atMs, event, job, pgid, pid, ppid });
  }
  return samples;
}

/**
 * Pure: fold validated actions into per-event cells. Every record
 * counts once — `actions` is the recurrence measure and `days` the
 * distinct-day proof; `entities` distinguishes one job (or one zombie
 * parent) acting repeatedly from a fleet-wide pattern, and `topJobs`
 * names the recurring offenders for the rss_kill_* cells.
 */
export function foldCruiseActions(samples: readonly CruiseActionSample[], lowerBound = false): CruiseActionCell[] {
  const cells = new Map<CruiseActionEvent, {
    actions: number;
    days: Set<string>;
    entities: Set<string>;
    jobCounts: Map<string, number>;
    firstMs: number;
    lastMs: number;
  }>();
  for (const sample of samples) {
    let cell = cells.get(sample.event);
    if (cell === undefined) {
      cell = {
        actions: 0,
        days: new Set(),
        entities: new Set(),
        jobCounts: new Map(),
        firstMs: sample.atMs,
        lastMs: sample.atMs,
      };
      cells.set(sample.event, cell);
    }
    cell.actions += 1;
    cell.days.add(new Date(sample.atMs).toISOString().slice(0, 10));
    if (sample.event === 'zombie_sigchld') {
      // The parent is the entity that failed to reap; the zombie pid
      // alone would count one leak per record.
      const entity = sample.ppid !== null ? `ppid:${sample.ppid}` : `pid:${sample.pid}`;
      cell.entities.add(entity);
    } else if (sample.job !== null) {
      cell.entities.add(`job:${sample.job}`);
      cell.jobCounts.set(sample.job, (cell.jobCounts.get(sample.job) ?? 0) + 1);
    }
    cell.firstMs = Math.min(cell.firstMs, sample.atMs);
    cell.lastMs = Math.max(cell.lastMs, sample.atMs);
  }
  return [...cells.entries()]
    .map(([event, cell]) => ({
      event,
      actions: cell.actions,
      days: cell.days.size,
      entities: cell.entities.size,
      topJobs: [...cell.jobCounts.entries()]
        .map(([job, count]) => ({ job, count }))
        .sort((a, b) => b.count - a.count || a.job.localeCompare(b.job))
        .slice(0, TOP_JOBS_MAX),
      firstSeen: new Date(cell.firstMs).toISOString(),
      lastSeen: new Date(cell.lastMs).toISOString(),
      lowerBound,
    }))
    .sort((a, b) => b.actions - a.actions || a.event.localeCompare(b.event));
}

const EVIDENCE = 'The evidence is metrics/cruise-actions.jsonl under the fleet runs directory (~/.ashlr-runs or $ASHLR_RUNS_DIR): the ops-side cruise package\'s runner (~/.ashlr-runs/bin/cruise-pkg/cruise/runner.py — pinned machinery, not this repository) appends one JSON record per enforcement step, but only while CRUISE_RSS_APPLY is set and no KILL file exists — {event:\'rss_kill_term\'|\'rss_kill_kill\'|\'rss_kill_eperm\', job, pgid, ts} from kill_group and {event:\'zombie_sigchld\', ppid, pid, ts} for each zombie reaped inside a live fleet job group, ts in epoch seconds. kill_group SIGTERMs the over-cap job\'s registered process group (the watchdog\'s per-lane learned cap sustained past its threshold), waits one grace window, then SIGKILLs survivors; rss_kill_eperm is the PermissionError path — the watchdog wanted to kill and was denied, so the job stayed over cap. zombie_sigchld is the SIGCHLD the runner sends a zombie\'s parent. Until this feed the journal had no reader at all — the shadow verdicts and runaway-daemon alerts have their own folds, but what the enforcement actually did was invisible to the improvement loop.';

const OWNERSHIP = 'What this repository owns is the fleet side the actions can implicate: the dispatchd job groups and queue/run registry the kills target, the job launcher whose children can accumulate as zombies, per-lane target and memory-pressure machinery in src/ and contrib/, and the jobs ledger the killed jobs\' outcomes land in. What it does not own is the cruise package itself — ops-side pinned Python under ~/.ashlr-runs/bin/cruise-pkg, changed only through Security review and re-pin — its learned per-lane RSS caps, sustain thresholds, grace window and kill ordering, the host\'s physical memory, and foreign processes outside fleet job groups.';

function seenText(cell: CruiseActionCell): string {
  return cell.firstSeen === cell.lastSeen
    ? ` First action ${cell.firstSeen}.`
    : ` Actions ${cell.firstSeen} through ${cell.lastSeen}.`;
}

function boundText(cell: CruiseActionCell): string {
  return cell.lowerBound ? ' The journal tail was truncated, so these counts are a lower bound.' : '';
}

function entitiesText(cell: CruiseActionCell): string {
  if (cell.entities === 0) return 'No action carried a usable job or parent id, so whether one offender or many acted is unknown.';
  return `The actions span ${cell.entities} distinct ${cell.event === 'zombie_sigchld' ? 'parent process(es)' : 'job(s)'}${cell.entities === 1 ? ' — the same one kept recurring' : ''}.`;
}

function jobsText(cell: CruiseActionCell): string {
  if (cell.topJobs.length === 0) return '';
  return ` The most frequent job id(s): ${cell.topJobs.map((j) => `${j.job} (${j.count})`).join(', ')}.`;
}

function termPrompt(cell: CruiseActionCell): string {
  return [
    `Phantom's host keeps recording cruise RSS enforcement terminations — ${cell.actions} rss_kill_term record(s) across ${cell.days} distinct UTC day(s) inside the window, each a SIGTERM delivered to a fleet job's process group for sustaining RSS above its learned per-lane cap.`,
    '',
    `${entitiesText(cell)}${seenText(cell)}${boundText(cell)}${jobsText(cell)}`,
    '',
    EVIDENCE,
    '',
    OWNERSHIP,
    '',
    `Find whether the recurring terminations are a fleet-side gap this repository can close — jobs whose memory profile the lane machinery should bound (a leak in this repo's launch or worker path, an unbounded child spawn, a missing cleanup on finish), lane targets that keep oversubscribing host memory, or a job class that needs a smaller scope. A job that ignores SIGTERM and also appears under rss_kill_kill needed the SIGKILL escalation — check whether the same job ids recur across both cells. If the kills are the enforcement working as designed on foreign pressure the fleet cannot relieve, or the learned caps need retuning, the cruise package is pinned ops machinery whose thresholds a session reports rather than edits — report no-change and name the evidence. Run the affected suite.`,
  ].join('\n');
}

function killPrompt(cell: CruiseActionCell): string {
  return [
    `Phantom's host keeps recording cruise RSS enforcement escalations — ${cell.actions} rss_kill_kill record(s) across ${cell.days} distinct UTC day(s) inside the window, each a SIGKILL sent after a job's process group survived the SIGTERM grace window while over its learned per-lane RSS cap.`,
    '',
    `${entitiesText(cell)}${seenText(cell)}${boundText(cell)}${jobsText(cell)}`,
    '',
    EVIDENCE,
    '',
    OWNERSHIP,
    '',
    `Find whether the recurring escalations are a fleet-side gap this repository can close — the same job ids appearing under rss_kill_term means those jobs needed SIGKILL to die, which points at work that does not shut down on SIGTERM (a worker ignoring the signal, an uninterruptible child, a launcher that never forwards it). Check whether the killed job ids recur — one job id dominating means a specific leaky job class, many distinct ids means a fleet-wide memory posture problem the lane-target machinery should see. If the escalations are the enforcement working as designed and the caps or grace window need retuning, the cruise package is pinned ops machinery whose thresholds a session reports rather than edits — report no-change and name the evidence. Run the affected suite.`,
  ].join('\n');
}

function epermPrompt(cell: CruiseActionCell): string {
  return [
    `Phantom's host keeps recording denied cruise RSS enforcement — ${cell.actions} rss_kill_eperm record(s) across ${cell.days} distinct UTC day(s) inside the window, each a PermissionError when the watchdog tried to signal an over-cap job's process group, so the kill never happened and the job stayed over cap.`,
    '',
    `${entitiesText(cell)}${seenText(cell)}${boundText(cell)}${jobsText(cell)}`,
    '',
    EVIDENCE,
    '',
    OWNERSHIP,
    '',
    `Find why the enforcement keeps being denied: each eperm means kill_group's killpg raised PermissionError — the cruise user could not signal the job's process group, so the over-cap job kept running while the watchdog logged the attempt and moved on. Check whether the affected job ids share a lane or launcher whose process-group ownership or uid differs from the cruise user's (a setuid helper, a sudo-spawned child, a group the cruise user is not in), whether this repository's job launcher sets process-group or session attributes that block signalling, and whether the denied jobs also appear under rss_kill_term/rss_kill_kill for other groups that did succeed — a split by lane or job class is the tell. The cruise package and its user are pinned ops machinery; this repository owns the launcher side. If the denials are an ops-side uid or capability problem no repo change can fix, report no-change and name the evidence. Run the affected suite.`,
  ].join('\n');
}

function zombiePrompt(cell: CruiseActionCell): string {
  return [
    `Phantom's host keeps recording zombie reaps inside fleet job groups — ${cell.actions} zombie_sigchld record(s) across ${cell.days} distinct UTC day(s) inside the window, each a SIGCHLD the cruise runner sent a zombie process's parent after finding the zombie inside a live fleet job group.`,
    '',
    `${entitiesText(cell)}${seenText(cell)}${boundText(cell)}`,
    '',
    EVIDENCE,
    '',
    OWNERSHIP,
    '',
    `Find which fleet job launcher keeps leaving unreaped children: a zombie inside a live job group means a child exited and its parent never wait()ed — the SIGCHLD is the runner's fix, so recurring reaps mean the leak keeps producing zombies faster than one reap per tick clears them. Check this repository's launch and worker paths for children spawned without a reaper (detached grandchildren, double-forked helpers, shell pipelines whose intermediate processes are never collected), and whether the zombie parents cluster on one lane or launcher — the distinct-parent count says how widespread the leak is. If the zombies come from pinned ops machinery or foreign processes misattributed to fleet groups, report no-change and name the evidence. Run the affected suite.`,
  ].join('\n');
}

const PROMPTS: Record<CruiseActionEvent, (cell: CruiseActionCell) => string> = {
  rss_kill_term: termPrompt,
  rss_kill_kill: killPrompt,
  rss_kill_eperm: epermPrompt,
  zombie_sigchld: zombiePrompt,
};

const TITLES: Record<CruiseActionEvent, string> = {
  rss_kill_term: 'Cruise RSS enforcement keeps terminating over-cap jobs',
  rss_kill_kill: 'Cruise RSS kills keep needing SIGKILL escalation',
  rss_kill_eperm: 'Cruise RSS enforcement keeps being denied',
  zombie_sigchld: 'Fleet job groups keep accumulating zombie children',
};

function cruiseActionsItem(cell: CruiseActionCell, repo: string): CloudBacklogItem {
  const id = `fleet-cruise-actions-${createHash('sha256').update(`cruise-actions:${cell.event}`).digest('hex').slice(0, 16)}`;
  return {
    id,
    title: TITLES[cell.event].slice(0, MAX_TITLE_CHARS),
    prompt: PROMPTS[cell.event](cell),
    area: 'cruise-actions',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

export interface CruiseActionsItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Runs dir holding metrics/cruise-actions.jsonl; $ASHLR_RUNS_DIR wins when set, else <home>/.ashlr-runs. */
  runsDir?: string;
  /** Journal override (default: join(runsDir, 'metrics', 'cruise-actions.jsonl'), the writer's own location). */
  journalPath?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Evidence window in hours (default CRUISE_ACTIONS_WINDOW_HOURS). */
  windowHours?: number;
  /** Most items one call emits (default CRUISE_ACTIONS_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Clock anchoring the window (default: now). */
  now?: Date;
}

/**
 * Backlog items for the cruise enforcement-action journal's recurring
 * event cells. Total: any read or fold failure yields no items
 * rather than throwing into discovery.
 */
export async function cruiseActionsBacklogItems(opts: CruiseActionsItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const home = opts.homeDir ?? homedir();
    // Same precedence the sibling fleet-evidence feeds apply: explicit
    // dir, then a non-empty ASHLR_RUNS_DIR, then ~/.ashlr-runs — an
    // empty env value is no dir at all, never the process cwd.
    const envRuns = process.env['ASHLR_RUNS_DIR']?.trim();
    const runsDir = opts.runsDir ?? (envRuns !== undefined && envRuns !== '' ? envRuns : join(home, '.ashlr-runs'));
    const journalPath = opts.journalPath ?? join(runsDir, CRUISE_ACTIONS_JOURNAL_RELATIVE);
    const nowMs = (opts.now ?? new Date()).getTime();
    const cutoffMs = nowMs - (opts.windowHours ?? CRUISE_ACTIONS_WINDOW_HOURS) * 3_600_000;
    const tail = await readLedgerTail(journalPath, CRUISE_ACTIONS_TAIL_BYTES);
    const samples = tail.state === 'read' ? parseCruiseActions(tail.text, cutoffMs, nowMs) : [];
    if (samples.length === 0) return [];
    const cells = foldCruiseActions(samples, tail.state === 'read' && tail.truncated === true)
      .filter((cell) => cell.actions >= CRUISE_ACTIONS_MIN_ACTIONS && cell.days >= CRUISE_ACTIONS_MIN_DAYS);
    const limit = Math.max(1, Math.min(opts.limit ?? CRUISE_ACTIONS_MAX_ITEMS, CRUISE_ACTIONS_ITEM_HARD_MAX));
    return cells.slice(0, limit).map((cell) => cruiseActionsItem(cell, repo));
  } catch {
    return [];
  }
}
