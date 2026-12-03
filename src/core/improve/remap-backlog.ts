/**
 * Dispatch REMAP event journal → self-improvement backlog items.
 *
 * The Mac dispatcher (contrib/mac/dispatchd.py, pinned ops code) scans
 * queue/ready.tsv once per tick. When a row's hinted lane cannot take the
 * job — held, at target, out of window or otherwise unavailable — the
 * router picks another lane and, when the remap guards approve it,
 * dispatchd appends one line per evaluation to the runs-root
 * <runs>/dispatch-events.log and launches on the picked lane:
 *
 *   YYYY-MM-DD HH:MM:SS REMAP <job> from=<lane> to=<lane> reason=<reason>
 *
 * with reason=free_capacity or reason=flash-promo for accepted overrides
 * and a trailing ' (refused)' when the remap guard rejected the pick (the
 * job then waits for its hinted lane). The ready.tsv hint itself is never
 * rewritten — the sibling queue_reroute feed covers the Leader's
 * persistent re-hinting receipts in work-market.jsonl; REMAP is the
 * dispatcher's ephemeral per-tick override, a different mechanism with a
 * different journal.
 *
 * Until now the REMAP stream had no reader at all: the kind appears in no
 * fold, report or backlog source in this repository. A job whose hint
 * keeps failing evaluation is re-scored every tick, so a row that never
 * satisfies its lane — a wrong hint, a lane chronically at target, or a
 * downstream gate that keeps refusing the launch — emits hundreds or
 * thousands of REMAP lines while jobs.jsonl records little or no launch
 * evidence for it. In the live journal the worst rows pass 1,300 remaps
 * across several UTC days with zero recorded launches; moderate rows
 * launch occasionally yet still churn remaps at many times the launch
 * rate. remapBacklogItems carries that churn into discoverBacklog.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. The runs-root dispatch-events.log is read once through
 *    readLedgerTail's bounded no-follow tail; nothing is written and no
 *    network is touched. A missing, unreadable or oversized-tail-miss
 *    yields no items. Note the candidate order trap: the planner-side
 *    queue/dispatch-events.log is a DIFFERENT stream (LEADER/GUARDIAN/
 *    AUTOAUTHOR events, no REMAP) — this feed reads the runs-root file
 *    the dispatcher appends to, never the queue candidate.
 *  - Rows count only under the writer's contract: a parseable
 *    'YYYY-MM-DD HH:MM:SS' stamp inside the window (the log's local
 *    wall time read as UTC, the same convention lane-empty-streak.ts
 *    applies), a REMAP body of <job> from=<lane> to=<lane>
 *    reason=<code> with optional ' (refused)', and LAUNCH bodies of at
 *    least job/repo/lane/tier. Malformed lines are skipped, never
 *    guessed; a job id or lane failing the fleet identifier shape
 *    drops the row.
 *  - Launch evidence is window-scoped: launches are counted from LAUNCH
 *    lines inside the same retained tail, so a job whose launches all
 *    predate the tail reads as unlaunched — prompts say 'no launch
 *    recorded inside the retained window', never 'never launched'.
 *  - Recurring means recorded across days: a job emits only at
 *    REMAP_JOB_MIN_EVENTS remaps across REMAP_JOB_MIN_DAYS distinct UTC
 *    days with remaps at least REMAP_PER_LAUNCH_MIN times its recorded
 *    launches — a one-tick spillover or a job that launches as fast as
 *    it is remapped never queues a session.
 *  - Truncation is stated, never hidden: when the bounded tail cuts
 *    older rows, every prompt says the counts are a lower bound.
 *  - Fleet machinery only: the journal describes this install's
 *    dispatcher and lanes, so items emit only when the backlog target's
 *    repository name is 'phantom'. Dedup is downstream: the item id
 *    hashes the job identity — never counts or timestamps — so a
 *    refresh re-derives the same id while the job keeps churning and a
 *    recovered job simply stops re-adding.
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { readLedgerTail } from '../router/outcomes.js';

/** Items one call may emit; churn cells are per job and the fleet queue is bounded. */
export const REMAP_BACKLOG_MAX_ITEMS = 8;
const REMAP_BACKLOG_ITEM_HARD_MAX = 25;
/** Evidence window: the sibling fleet-evidence convention. */
export const REMAP_WINDOW_HOURS = 168;
/**
 * Bounded tail of the append-only journal. At the observed dispatch
 * cadence a week of ticks is a few megabytes of mostly EMPTY_SIGNAL and
 * LANE_HOLD noise; this covers the window with headroom, and prompts
 * state any truncation as a lower bound.
 */
const REMAP_TAIL_BYTES = 8 * 1024 * 1024;
/**
 * REMAP evaluations a job needs inside the window before the count
 * means churn rather than ordinary spillover — roughly an hour of
 * per-tick re-scoring at the observed cadence.
 */
export const REMAP_JOB_MIN_EVENTS = 20;
/** Distinct UTC days the remap evidence must span — the recurring bar every sibling feed applies. */
export const REMAP_JOB_MIN_DAYS = 2;
/** Remaps per recorded in-window launch at which churn dominates launching — unlaunched jobs qualify outright. */
export const REMAP_PER_LAUNCH_MIN = 8;
/** Journal path under the runs dir: the runs-ROOT file dispatchd appends to (never queue/dispatch-events.log, a different stream). */
export const REMAP_EVENTS_RELATIVE = 'dispatch-events.log';
/** The fleet's own repository label: dispatch evidence is this install's machinery, never another target's. */
const FLEET_REPO_NAME = 'phantom';
/** Fleet job and lane identifier shapes, mirrored from lane-empty-streak.ts. */
const JOB_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
const LANE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const REASON = /^[A-Za-z0-9_-]{1,64}$/;
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** Distinct UTC days quoted inside one prompt before the rest is summarized. */
const MAX_PROMPT_DAYS = 4;
/** Remap lane pairs quoted inside one prompt before the rest is summarized. */
const MAX_PROMPT_PAIRS = 3;

const EVENT = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}) ([A-Z][A-Z0-9_-]{0,63})(?: (.*))?$/;
const CLOCK = /^(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d$/;
const REMAP_BODY = /^([A-Za-z0-9][A-Za-z0-9._-]{0,79}) from=([A-Za-z0-9][A-Za-z0-9._-]{0,63}) to=([A-Za-z0-9][A-Za-z0-9._-]{0,63}) reason=([A-Za-z0-9_-]{1,64})( \(refused\))?$/;

export interface RemapItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Runs dir holding dispatch-events.log; $ASHLR_RUNS_DIR wins when absolute, else ~/.ashlr-runs. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Evidence window in hours (default REMAP_WINDOW_HOURS). */
  windowHours?: number;
  /** Journal override (default: <runsDir>/dispatch-events.log). */
  journalPath?: string;
  /** Most items one call emits (default REMAP_BACKLOG_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Clock anchoring the window (default: now). */
  now?: Date;
}

/** The repository name the fleet machinery records: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

const sha = (value: string): string => createHash('sha256').update(value).digest('hex').slice(0, 16);

const dayOfMs = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

/**
 * The log's local wall-time stamps carry no zone; reading them as UTC
 * keeps every row on one clock — the same convention
 * lane-empty-streak.ts applies to this journal.
 */
function eventMs(date: string, clock: string): number {
  if (!CLOCK.test(clock)) return NaN;
  const ms = Date.parse(date + 'T' + clock + 'Z');
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === date ? ms : NaN;
}

// ---------------------------------------------------------------------------
// Fold — one pass over the journal tail
// ---------------------------------------------------------------------------

/** Per-job launch-remap evidence accumulated inside the window. */
export interface RemapCell {
  job: string;
  /** REMAP lines recorded for the job inside the window. */
  remaps: number;
  /** Of those, lines whose router pick the remap guard refused (' (refused)' suffix). */
  refused: number;
  /** LAUNCH lines recorded for the job inside the window — window-scoped, not lifetime. */
  launches: number;
  /** Distinct UTC days the remaps landed on. */
  days: Set<string>;
  /** from→to pair → count, the dominant spillover directions first. */
  pairs: Map<string, number>;
  firstMs: number | null;
  lastMs: number | null;
}

export interface RemapFold {
  jobs: Map<string, RemapCell>;
  /** Timestamped lines that failed the event or body shape. */
  malformedLines: number;
}

/**
 * Pure: fold one journal tail into per-job remap cells. Only REMAP and
 * LAUNCH lines inside [nowMs - windowHours, nowMs] count; other event
 * kinds, out-of-window rows, malformed bodies and identifier-shape
 * failures are skipped. A REMAP body counts only with all four
 * from=/to=/reason= fields; a LAUNCH body counts the job on its first
 * token when at least repo/lane/tier tokens follow.
 */
export function foldRemapEvents(text: string, nowMs: number, windowHours: number): RemapFold {
  const fold: RemapFold = { jobs: new Map(), malformedLines: 0 };
  const since = nowMs - windowHours * 3_600_000;
  const until = nowMs;
  for (const line of text.split('\n')) {
    const m = EVENT.exec(line);
    if (!m) {
      // A timestamped row that fails the event shape is corrupt; unrelated
      // non-event text (a partial append) is simply not evidence.
      if (/^\d{4}-\d{2}-\d{2} /.test(line)) fold.malformedLines += 1;
      continue;
    }
    const ms = eventMs(m[1]!, m[2]!);
    if (!Number.isFinite(ms)) { fold.malformedLines += 1; continue; }
    if (ms < since || ms > until) continue;
    const kind = m[3]!;
    const rest = m[4];
    if (kind === 'REMAP') {
      const r = rest === undefined ? null : REMAP_BODY.exec(rest);
      if (r === null || !JOB_ID.test(r[1]!) || !LANE.test(r[2]!) || !LANE.test(r[3]!) || !REASON.test(r[4]!)) {
        fold.malformedLines += 1;
        continue;
      }
      const job = r[1]!;
      let cell = fold.jobs.get(job);
      if (cell === undefined) {
        cell = { job, remaps: 0, refused: 0, launches: 0, days: new Set(), pairs: new Map(), firstMs: null, lastMs: null };
        fold.jobs.set(job, cell);
      }
      cell.remaps += 1;
      if (r[5] !== undefined) cell.refused += 1;
      const pair = `${r[2]!}>${r[3]!}`;
      cell.pairs.set(pair, (cell.pairs.get(pair) ?? 0) + 1);
      cell.days.add(dayOfMs(ms));
      cell.firstMs = cell.firstMs === null ? ms : Math.min(cell.firstMs, ms);
      cell.lastMs = cell.lastMs === null ? ms : Math.max(cell.lastMs, ms);
      continue;
    }
    if (kind === 'LAUNCH') {
      const parts = rest === undefined ? [] : rest.split(/\s+/);
      if (parts.length < 4 || !JOB_ID.test(parts[0]!)) {
        fold.malformedLines += 1;
        continue;
      }
      const job = parts[0]!;
      let cell = fold.jobs.get(job);
      if (cell === undefined) {
        cell = { job, remaps: 0, refused: 0, launches: 0, days: new Set(), pairs: new Map(), firstMs: null, lastMs: null };
        fold.jobs.set(job, cell);
      }
      cell.launches += 1;
      continue;
    }
  }
  return fold;
}

// ---------------------------------------------------------------------------
// Cells — recurring evidence only
// ---------------------------------------------------------------------------

/**
 * Pure: jobs whose remap churn reaches the recurring bars — enough
 * remaps across enough distinct UTC days, with remaps at least
 * REMAP_PER_LAUNCH_MIN times the recorded in-window launches (zero
 * launches qualifies outright). Sorted by remap count descending — the
 * heaviest churn first — then job id.
 */
export function remapChurnCells(fold: RemapFold): RemapCell[] {
  return [...fold.jobs.values()]
    .filter((cell) =>
      cell.remaps >= REMAP_JOB_MIN_EVENTS &&
      cell.days.size >= REMAP_JOB_MIN_DAYS &&
      cell.remaps >= REMAP_PER_LAUNCH_MIN * Math.max(cell.launches, 1))
    .sort((a, b) => b.remaps - a.remaps || a.job.localeCompare(b.job));
}

// ---------------------------------------------------------------------------
// Item builders
// ---------------------------------------------------------------------------

const EVIDENCE = 'The evidence is dispatch-events.log at the root of the fleet runs directory (~/.ashlr-runs or $ASHLR_RUNS_DIR) — the runs-ROOT file the dispatcher appends to each tick, a different stream from queue/dispatch-events.log (planner events: LEADER, GUARDIAN, AUTOAUTHOR). Each REMAP line records one ready-row evaluation where the hinted lane could not take the job and the router picked another: `REMAP <job> from=<lane> to=<lane> reason=<code>`, accepted as free_capacity or flash-promo, or refused with a trailing \' (refused)\' when the remap guard rejects the pick. The ready.tsv hint itself is never rewritten — that is the sibling queue_reroute feed\'s work-market.jsonl receipts, a different mechanism. `phm fleet lane-streaks --json` folds the same log\'s launches and empty outcomes per lane, `phm route explain --json` replays route decisions, and the stuck-queue fold (`phm jobs stuck` readers in src/core/queue/stuck.ts) lists READY rows with no recorded launch — the never-launched subset of this churn.';

const NO_CHANGE = 'If the window has rolled forward, the job finished, was retired or superseded, its lane hint was corrected, the churn traces to a deliberate hold or quota window on the hinted lane, this checkout is not the fleet repository the journal describes, or the cause is owner-side — report no-change and name the evidence.';

const boundNote = (lowerBound: boolean): string =>
  lowerBound ? ' The journal tail was truncated at the bounded read, so these counts cover only the retained window — a lower bound, not the full window.' : '';

const daysText = (days: readonly string[]): string => {
  const shown = days.slice(0, MAX_PROMPT_DAYS).join(', ');
  return days.length > MAX_PROMPT_DAYS ? `${shown} (+${days.length - MAX_PROMPT_DAYS} more)` : shown;
};

const isoOrNull = (ms: number | null): string | null => ms === null ? null : new Date(ms).toISOString();

/** The job's dominant from→to spillover directions, most frequent first. */
const topPairs = (cell: RemapCell): string[] =>
  [...cell.pairs.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, MAX_PROMPT_PAIRS)
    .map(([pair, count]) => `${pair} ×${count}`);

function remapPrompt(cell: RemapCell, lowerBound: boolean): string {
  const days = [...cell.days].sort();
  const firstSeen = isoOrNull(cell.firstMs);
  const lastSeen = isoOrNull(cell.lastMs);
  const seenText = firstSeen === null || lastSeen === null ? ''
    : firstSeen === lastSeen ? ` Recorded ${firstSeen}.` : ` Recorded ${firstSeen} through ${lastSeen}.`;
  const pairs = topPairs(cell);
  const pairText = pairs.length === 0 ? '' : ` Dominant spillover: ${pairs.join(', ')}.`;
  const refusedNote = cell.refused > 0
    ? ` ${cell.refused} of those evaluations ended in a refused remap — the router's pick failed the remap guard and the job kept waiting on its hinted lane.`
    : '';
  const launchText = cell.launches === 0
    ? 'No LAUNCH for this job is recorded inside the retained window — the churn never converted to a recorded launch here.'
    : `${cell.launches} LAUNCH line(s) for this job are recorded inside the retained window — it launches, but at a small fraction of its remap evaluations.`;
  return [
    `Phantom's dispatcher has re-scored fleet job '${cell.job}' through ${cell.remaps} launch remaps across ${days.length} UTC day(s) (${daysText(days)}) inside the last ${REMAP_WINDOW_HOURS} hours — each one a ready-row evaluation whose hinted lane could not take the job.`,
    '',
    `A REMAP fires once per tick per waiting row: when the hinted lane is held, at target or otherwise unavailable, the router picks another lane and the remap guard either accepts it (the job launches there; the ready.tsv hint is never rewritten) or refuses it (the job waits). ${cell.remaps} evaluations means the row sat unsatisfied for hundreds of ticks.${refusedNote}${pairText}${seenText}${boundNote(lowerBound)}`,
    '',
    launchText,
    '',
    EVIDENCE,
    '',
    `Find which side owns the churn before changing anything: read the job's current row in queue/ready.tsv under the runs dir — its hinted lane, tier and requirements spec — then check whether that lane was genuinely unavailable (queue/status.json lane targets and held flags, LANE_HOLD and LOADGATE lines in the same journal) or whether the hint itself is wrong for the job's size, repo or capabilities (compare \`phm route explain --json\` decisions and the router weights fold in src/core/improve/router-weights-backlog.ts's evidence). A job remapped hundreds of times with no recorded launch is launch starvation the stuck-queue fold may already list — if so, the durable fix is the hint or the lane's capacity evidence, not the dispatcher (pinned ops code). A job that launches but churns remaps at many times its launch rate has a hint that keeps losing to capacity — the market's route_decisions and this journal's from→to pairs show which lanes keep absorbing it.`,
    '',
    `If the churn traces to a deliberate hold, a quota window, a retired or superseded job, a since-corrected hint, or owner-side state, report no-change and name the evidence. ${NO_CHANGE}`,
  ].join('\n');
}

function remapItem(cell: RemapCell, repo: string, truncated: boolean): CloudBacklogItem {
  const launchNote = cell.launches === 0 ? 'with no recorded launch' : `against ${cell.launches} recorded launch(es)`;
  return {
    id: `fleet-remap-churn-${sha(`remap-churn:${cell.job}`)}`,
    title: `Fleet job ${cell.job} churned through ${cell.remaps} launch remaps ${launchNote}`.slice(0, MAX_TITLE_CHARS),
    prompt: remapPrompt(cell, truncated),
    area: 'dispatch-remap',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for jobs whose recorded launch-remap churn reaches the
 * recurring bars. Total: any read or fold failure yields no items rather
 * than throwing into discovery.
 */
export async function remapBacklogItems(opts: RemapItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const home = opts.homeDir ?? homedir();
    // Same precedence the sibling fleet-evidence feeds apply: explicit dir,
    // then an absolute ASHLR_RUNS_DIR, then ~/.ashlr-runs — a relative or
    // empty env value is never the process cwd.
    const envRuns = process.env['ASHLR_RUNS_DIR'];
    const runsDir = opts.runsDir ?? (envRuns !== undefined && envRuns.startsWith('/') ? envRuns : join(home, '.ashlr-runs'));
    const nowMs = (opts.now ?? new Date()).getTime();
    const windowHours = opts.windowHours ?? REMAP_WINDOW_HOURS;
    const path = opts.journalPath ?? join(runsDir, REMAP_EVENTS_RELATIVE);
    const tail = await readLedgerTail(path, REMAP_TAIL_BYTES);
    if (tail.state !== 'read') return [];
    const fold = foldRemapEvents(tail.text, nowMs, windowHours);
    if (fold.jobs.size === 0) return [];
    const truncated = tail.truncated;
    const cells = remapChurnCells(fold);
    const limit = Math.max(1, Math.min(opts.limit ?? REMAP_BACKLOG_MAX_ITEMS, REMAP_BACKLOG_ITEM_HARD_MAX));
    return cells.slice(0, limit).map((cell) => remapItem(cell, repo, truncated));
  } catch {
    return [];
  }
}
