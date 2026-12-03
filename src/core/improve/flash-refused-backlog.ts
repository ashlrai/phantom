/**
 * Dispatch DEVIN_FLASH_REFUSED event journal → self-improvement backlog items.
 *
 * The Mac dispatcher (contrib/mac/dispatchd.py, pinned ops code) evaluates
 * every ready.tsv row once per tick. A row whose route is devin-flash —
 * an explicit lane hint, or a devin-source row the router remapped onto
 * the promo lane — is re-checked by the pinned devin_flash_lane.py gate
 * before it can launch: the free-promo window, repo/size/acceptance
 * eligibility, the yield and capacity reads, then a fail-closed
 * `devin models list` cost-tier re-check. When any check refuses, dispatchd
 * appends one line per evaluation to the runs-root
 * <runs>/dispatch-events.log and keeps the row queued on its flash route —
 * unlike REMAP there is no reroute to another lane:
 *
 *   YYYY-MM-DD HH:MM:SS DEVIN_FLASH_REFUSED <job> <reason>
 *
 * with reason drawn from the gate's own vocabulary — size-not-sm,
 * repo-not-eligible, no-clear-acceptance (eligibility verdicts the queued
 * row cannot outwait), no-capacity, yield-not-holding, acp-request
 * (capacity and policy windows), promo-ended, clock-unreadable (the promo
 * window itself), model-not-swe-2-flash, lightning-blocked,
 * cost_tier-not-free, cost_tier-unreadable, models-list-unreadable (the
 * fail-closed model re-check), and helper-missing, helper-error,
 * gate-error (dispatchd's own wrapper faults).
 *
 * Until now the refusal stream fed only live surfaces: `phm fleet stuck`
 * / fleet.stuck.v1 and the unified inbox's dispatch-stuck source classify
 * a job as stuck while its newest refusal is inside a one-hour quiet
 * window, and self_aware.py reads the last fifteen minutes for its
 * lane-gate display. Neither folds the recurring pattern into work: a row
 * refused every tick for days — in the live journal four phantom jobs
 * passed 600-850 refusals each across five UTC days with no recorded
 * launch — is launch starvation the same shape REMAP churn takes on a
 * different gate, and the durable fix (a corrected hint, a re-scoped job,
 * a retired row) is exactly what a backlog session investigates.
 * flashRefusedBacklogItems carries that churn into discoverBacklog.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. The runs-root dispatch-events.log is read once through
 *    readLedgerTail's bounded no-follow tail; nothing is written and no
 *    network is touched. A missing, unreadable or oversized-tail-miss
 *    yields no items. The candidate-order trap applies here too: the
 *    planner-side queue/dispatch-events.log is a DIFFERENT stream — this
 *    feed reads the runs-root file the dispatcher appends to.
 *  - Rows count only under the writer's contract: a parseable
 *    'YYYY-MM-DD HH:MM:SS' stamp inside the window (the log's local wall
 *    time read as UTC, the same convention lane-empty-streak.ts and
 *    remap-backlog.ts apply), the DEVIN_FLASH_REFUSED kind, a job id in
 *    the fleet identifier shape, and a non-empty reason tail. Malformed
 *    lines are skipped, never guessed.
 *  - Launch evidence is window-scoped: launches are counted from LAUNCH
 *    lines inside the same retained tail, so a job whose launches all
 *    predate the tail reads as unlaunched — prompts say 'no launch
 *    recorded inside the retained window', never 'never launched'.
 *  - Recurring means recorded across days: a job emits only at
 *    FLASH_REFUSED_JOB_MIN_EVENTS refusals across
 *    FLASH_REFUSED_JOB_MIN_DAYS distinct UTC days with refusals at least
 *    FLASH_REFUSED_PER_LAUNCH_MIN times its recorded launches — a
 *    one-tick spillover or a job that launches as fast as it is refused
 *    never queues a session.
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
export const FLASH_REFUSED_BACKLOG_MAX_ITEMS = 8;
const FLASH_REFUSED_BACKLOG_ITEM_HARD_MAX = 25;
/** Evidence window: the sibling fleet-evidence convention. */
export const FLASH_REFUSED_WINDOW_HOURS = 168;
/**
 * Bounded tail of the append-only journal — the same 8 MiB the sibling
 * fleet folds (remap, fleet-gap) read this log at. At the observed
 * dispatch cadence that covers several days of ticks; prompts state any
 * truncation as a lower bound.
 */
const FLASH_REFUSED_TAIL_BYTES = 8 * 1024 * 1024;
/**
 * Refusals a job needs inside the window before the count means churn
 * rather than ordinary gate spillover — roughly an hour of per-tick
 * re-scoring at the observed cadence.
 */
export const FLASH_REFUSED_JOB_MIN_EVENTS = 20;
/** Distinct UTC days the refusal evidence must span — the recurring bar every sibling feed applies. */
export const FLASH_REFUSED_JOB_MIN_DAYS = 2;
/** Refusals per recorded in-window launch at which churn dominates launching — unlaunched jobs qualify outright. */
export const FLASH_REFUSED_PER_LAUNCH_MIN = 8;
/** Journal path under the runs dir: the runs-ROOT file dispatchd appends to (never queue/dispatch-events.log, a different stream). */
export const FLASH_REFUSED_EVENTS_RELATIVE = 'dispatch-events.log';
/** The fleet's own repository label: dispatch evidence is this install's machinery, never another target's. */
const FLEET_REPO_NAME = 'phantom';
/** Fleet job identifier shape, mirrored from remap-backlog.ts. */
const JOB_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** Distinct UTC days quoted inside one prompt before the rest is summarized. */
const MAX_PROMPT_DAYS = 4;
/** Refusal reasons quoted inside one prompt before the rest is summarized. */
const MAX_PROMPT_REASONS = 4;
/** Reason tail cap, mirrored from findStuckJobs' own reason bound. */
const MAX_REASON_CHARS = 120;

const EVENT = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}) ([A-Z][A-Z0-9_-]{0,63})(?: (.*))?$/;
const CLOCK = /^(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d$/;
const REFUSAL_BODY = /^([A-Za-z0-9][A-Za-z0-9._-]{0,79})(?:[ \t]+(.*))?$/;

export interface FlashRefusedItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Runs dir holding dispatch-events.log; $ASHLR_RUNS_DIR wins when absolute, else ~/.ashlr-runs. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Evidence window in hours (default FLASH_REFUSED_WINDOW_HOURS). */
  windowHours?: number;
  /** Journal override (default: <runsDir>/dispatch-events.log). */
  journalPath?: string;
  /** Most items one call emits (default FLASH_REFUSED_BACKLOG_MAX_ITEMS, hard-capped). */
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
 * lane-empty-streak.ts and remap-backlog.ts apply to this journal.
 */
function eventMs(date: string, clock: string): number {
  if (!CLOCK.test(clock)) return NaN;
  const ms = Date.parse(date + 'T' + clock + 'Z');
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === date ? ms : NaN;
}

// ---------------------------------------------------------------------------
// Fold — one pass over the journal tail
// ---------------------------------------------------------------------------

/** Per-job flash-refusal evidence accumulated inside the window. */
export interface FlashRefusedCell {
  job: string;
  /** DEVIN_FLASH_REFUSED lines recorded for the job inside the window. */
  refusals: number;
  /** LAUNCH lines recorded for the job inside the window — window-scoped, not lifetime. */
  launches: number;
  /** Distinct UTC days the refusals landed on. */
  days: Set<string>;
  /** Reason tail → count, the gate's own verdict text verbatim. */
  reasons: Map<string, number>;
  firstMs: number | null;
  lastMs: number | null;
}

export interface FlashRefusedFold {
  jobs: Map<string, FlashRefusedCell>;
  /** Timestamped lines that failed the event or body shape. */
  malformedLines: number;
}

const newCell = (job: string): FlashRefusedCell =>
  ({ job, refusals: 0, launches: 0, days: new Set(), reasons: new Map(), firstMs: null, lastMs: null });

/**
 * Pure: fold one journal tail into per-job flash-refusal cells. Only
 * DEVIN_FLASH_REFUSED and LAUNCH lines inside [nowMs - windowHours,
 * nowMs] count; other event kinds, out-of-window rows, malformed bodies
 * and identifier-shape failures are skipped. A refusal body counts the
 * job on its first token with the remainder kept verbatim as the gate's
 * reason (whitespace collapsed, capped); a LAUNCH body counts the job on
 * its first token when at least repo/lane/tier tokens follow — the same
 * launch contract remap-backlog.ts applies.
 */
export function foldFlashRefusedEvents(text: string, nowMs: number, windowHours: number): FlashRefusedFold {
  const fold: FlashRefusedFold = { jobs: new Map(), malformedLines: 0 };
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
    if (kind === 'DEVIN_FLASH_REFUSED') {
      const r = rest === undefined ? null : REFUSAL_BODY.exec(rest);
      if (r === null || !JOB_ID.test(r[1]!)) {
        fold.malformedLines += 1;
        continue;
      }
      const job = r[1]!;
      const reason = (r[2] ?? '').replace(/\s+/g, ' ').trim().slice(0, MAX_REASON_CHARS);
      let cell = fold.jobs.get(job);
      if (cell === undefined) {
        cell = newCell(job);
        fold.jobs.set(job, cell);
      }
      cell.refusals += 1;
      cell.reasons.set(reason, (cell.reasons.get(reason) ?? 0) + 1);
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
        cell = newCell(job);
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
 * Pure: jobs whose flash-refusal churn reaches the recurring bars —
 * enough refusals across enough distinct UTC days, with refusals at
 * least FLASH_REFUSED_PER_LAUNCH_MIN times the recorded in-window
 * launches (zero launches qualifies outright). Sorted by refusal count
 * descending — the heaviest churn first — then job id.
 */
export function flashRefusedChurnCells(fold: FlashRefusedFold): FlashRefusedCell[] {
  return [...fold.jobs.values()]
    .filter((cell) =>
      cell.refusals >= FLASH_REFUSED_JOB_MIN_EVENTS &&
      cell.days.size >= FLASH_REFUSED_JOB_MIN_DAYS &&
      cell.refusals >= FLASH_REFUSED_PER_LAUNCH_MIN * Math.max(cell.launches, 1))
    .sort((a, b) => b.refusals - a.refusals || a.job.localeCompare(b.job));
}

// ---------------------------------------------------------------------------
// Item builders
// ---------------------------------------------------------------------------

const EVIDENCE = 'The evidence is dispatch-events.log at the root of the fleet runs directory (~/.ashlr-runs or $ASHLR_RUNS_DIR) — the runs-ROOT file the dispatcher appends to each tick, a different stream from queue/dispatch-events.log (planner events). Each DEVIN_FLASH_REFUSED line records one evaluation where the job\'s devin-flash route failed the pinned gate — the free-promo window (promo-ended after the cutoff, clock-unreadable), repo/size/acceptance eligibility (repo-not-eligible, size-not-sm, no-clear-acceptance), the yield and capacity reads (yield-not-holding, no-capacity, acp-request), or the fail-closed model cost-tier re-check (model-not-swe-2-flash, lightning-blocked, cost_tier-not-free, cost_tier-unreadable, models-list-unreadable) — or dispatchd\'s own wrapper faults (helper-missing, helper-error, gate-error). The row keeps its flash route and waits; unlike REMAP it is not rerouted to another lane. `phm fleet stuck --json` (the fleet.stuck.v1 report `phm fleet vitals` summarizes) is the live view of the same journal\'s *_REFUSED/*_FAILED lines while they keep firing inside its one-hour quiet window, and the unified inbox\'s dispatch-stuck source lists each stuck job — this fold is the recurring multi-day pattern those point-in-time surfaces do not carry into work.';

const NO_CHANGE = 'If the window has rolled forward, the job finished, was retired or superseded, its flash route was corrected or the row re-hinted, the promo window reopened or ended for good, the churn traces to a deliberate capacity hold, this checkout is not the fleet repository the journal describes, or the cause is pinned/host-side machinery — report no-change and name the evidence.';

const boundNote = (lowerBound: boolean): string =>
  lowerBound ? ' The journal tail was truncated at the bounded read, so these counts cover only the retained window — a lower bound, not the full window.' : '';

const daysText = (days: readonly string[]): string => {
  const shown = days.slice(0, MAX_PROMPT_DAYS).join(', ');
  return days.length > MAX_PROMPT_DAYS ? `${shown} (+${days.length - MAX_PROMPT_DAYS} more)` : shown;
};

const isoOrNull = (ms: number | null): string | null => ms === null ? null : new Date(ms).toISOString();

/** The job's dominant refusal reasons, most frequent first. */
const topReasons = (cell: FlashRefusedCell): string[] =>
  [...cell.reasons.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, MAX_PROMPT_REASONS)
    .map(([reason, count]) => `${reason === '' ? '(no reason recorded)' : reason} ×${count}`);

function flashRefusedPrompt(cell: FlashRefusedCell, lowerBound: boolean): string {
  const days = [...cell.days].sort();
  const firstSeen = isoOrNull(cell.firstMs);
  const lastSeen = isoOrNull(cell.lastMs);
  const seenText = firstSeen === null || lastSeen === null ? ''
    : firstSeen === lastSeen ? ` Recorded ${firstSeen}.` : ` Recorded ${firstSeen} through ${lastSeen}.`;
  const reasons = topReasons(cell);
  const reasonText = reasons.length === 0 ? '' : ` Dominant refusal reasons: ${reasons.join(', ')}.`;
  const launchText = cell.launches === 0
    ? 'No LAUNCH for this job is recorded inside the retained window — the refusals never converted to a recorded launch here.'
    : `${cell.launches} LAUNCH line(s) for this job are recorded inside the retained window — it launches, but at a small fraction of its refusal evaluations.`;
  return [
    `Phantom's dispatcher has refused fleet job '${cell.job}' on its devin-flash route ${cell.refusals} time(s) across ${days.length} UTC day(s) (${daysText(days)}) inside the last ${FLASH_REFUSED_WINDOW_HOURS} hours — each one a per-tick gate evaluation that kept the row queued.`,
    '',
    `A DEVIN_FLASH_REFUSED fires once per tick per flash-routed row: dispatchd re-checks the pinned devin_flash_lane gate — promo window, repo/size/acceptance eligibility, yield and capacity, then the fail-closed model cost-tier re-check — and on a refusal the row keeps its flash route and waits; it is not rerouted to another lane the way a REMAP'd hint is. ${cell.refusals} evaluations means the row sat refused for hundreds of ticks.${reasonText}${seenText}${boundNote(lowerBound)}`,
    '',
    `Read the dominant reasons against what can ever pass: eligibility verdicts (repo-not-eligible, size-not-sm, no-clear-acceptance) are properties of the queued job — size class, repo and prompt — so a row carrying one churns until the hint or the job spec changes; capacity and policy reads (no-capacity, yield-not-holding, acp-request) are windows that can clear; promo-ended is permanent once the cutoff passes; the model/cost-tier and helper/gate-error families are pinned-machinery faults.`,
    '',
    launchText,
    '',
    EVIDENCE,
    '',
    `Find which side owns the churn before changing anything: read the job's current row in queue/ready.tsv under the runs dir — its lane hint, repo, tier and prompt path — plus any <job>.size sidecar, then check whether the refusal reason can ever pass for that row (a size-not-sm job needs a smaller spec or a different lane; a repo-not-eligible row needs a flash-eligible repo or a different hint; no-capacity/yield-not-holding churn is the promo lane's designed backpressure — if the window never opens for this row, the durable fix is the hint, not the gate, which is pinned ops code). Join metrics/jobs.jsonl for the job's launch/finish/publish rows and queue/work-market.jsonl route_decisions for what the market kept offering it.`,
    '',
    `If the window has rolled forward, the job was re-hinted or retired, the promo ended for good, the refusals trace to a deliberate capacity hold, or the cause is owner-side pinned machinery, report no-change and name the evidence. ${NO_CHANGE}`,
  ].join('\n');
}

function flashRefusedItem(cell: FlashRefusedCell, repo: string, truncated: boolean): CloudBacklogItem {
  const launchNote = cell.launches === 0 ? 'with no recorded launch' : `against ${cell.launches} recorded launch(es)`;
  return {
    id: `fleet-flash-refused-${sha(`flash-refused:${cell.job}`)}`,
    title: `Fleet job ${cell.job} churned through ${cell.refusals} devin-flash refusals ${launchNote}`.slice(0, MAX_TITLE_CHARS),
    prompt: flashRefusedPrompt(cell, truncated),
    area: 'dispatch-flash-refused',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for jobs whose recorded devin-flash refusal churn reaches
 * the recurring bars. Total: any read or fold failure yields no items
 * rather than throwing into discovery.
 */
export async function flashRefusedBacklogItems(opts: FlashRefusedItemsOptions): Promise<CloudBacklogItem[]> {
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
    const windowHours = opts.windowHours ?? FLASH_REFUSED_WINDOW_HOURS;
    const path = opts.journalPath ?? join(runsDir, FLASH_REFUSED_EVENTS_RELATIVE);
    const tail = await readLedgerTail(path, FLASH_REFUSED_TAIL_BYTES);
    if (tail.state !== 'read') return [];
    const fold = foldFlashRefusedEvents(tail.text, nowMs, windowHours);
    if (fold.jobs.size === 0) return [];
    const truncated = tail.truncated;
    const cells = flashRefusedChurnCells(fold);
    const limit = Math.max(1, Math.min(opts.limit ?? FLASH_REFUSED_BACKLOG_MAX_ITEMS, FLASH_REFUSED_BACKLOG_ITEM_HARD_MAX));
    return cells.slice(0, limit).map((cell) => flashRefusedItem(cell, repo, truncated));
  } catch {
    return [];
  }
}
