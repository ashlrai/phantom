/**
 * Planner-pass outcome rows → self-improvement backlog items.
 *
 * The planner-side queue/dispatch-events.log — the stream
 * dispatchEventsCandidates orders before the runs-root file — carries
 * one row per fleet brain event. Its LEADER rows are the planner
 * pass's own verdicts: `phm fleet planner-tick --apply` fires
 * runPlannerPass (src/core/fleet/planner-run.ts), which appends
 * `LEADER <executor> ok` on exit 0 and `LEADER <executor> rc=<code>`
 * on any nonzero close (rc=124 on the timeout kill); the ops-side
 * hourly executor writes the same kind — `LEADER fixups=N …` counter
 * rows for healthy passes, `LEADER <executor> rc=N` for failed ones.
 *
 * The row-shape convention is planner-failover.ts's, verbatim: a
 * healthy pass never carries `rc=` — the ops writer emits the `rc=`
 * shape only on its failure path, and the VALUE is unreliable (the
 * Oct 31 usage-limit death was recorded rc=0), so `<token> rc=` marks
 * the failure and the number is never read. Any LEADER row not
 * matching that shape is a pass. PLANNER_TICK rows on the same file
 * record only the tick's run/skip DECISION (src/cli/fleet-planner-tick.ts)
 * — fleetGapBacklogItems folds those into stall and admission-gap
 * items — so a planner whose every pass dies still ticks on time and
 * no gap ever forms. `phm fleet brains` answers last-act staleness
 * and readPlannerHealth answers the newest streak; neither folds
 * recurrence across days into work. Until now a planner login that
 * kept failing — usage-limit, auth rejection, executor faults — was
 * visible only inside those point-in-time reports, and the fleet's
 * intake brain could die for days without becoming a backlog item.
 *
 * plannerPassBacklogItems carries the LEADER rows into
 * discoverBacklog, so `phm improve discover` and the scheduler's
 * autoDiscover queue it exactly like the sibling fleet-gap source.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. The log is read once through readLedgerTail's bounded
 *    no-follow tail on the first readable candidate in the
 *    dispatchEventsCandidates order — the same precedence
 *    planner-failover and fleet-brains apply; the two logs are never
 *    merged. Nothing is written and no process is inspected.
 *  - Missing, non-file or unreadable evidence yields no items —
 *    unknown stays unknown, never a guessed tally. A truncated tail
 *    still folds the retained rows with the prompts stating the
 *    counts as lower bounds.
 *  - Rows count only under the writers' contract: the shared
 *    `YYYY-MM-DD HH:MM:SS KIND <rest>` event shape, kind exactly
 *    'LEADER', a localTimestamp stamp not in the future, and the
 *    planner-failover failure shape for the verdict. Malformed lines,
 *    other kinds and off-contract rows are skipped, never guessed.
 *  - Only LEADER rows fold. OPUS-LEADER, AUTOAUTHOR, ORCH-JOB and
 *    GUARDIAN rows are ops-side free text this repo reads only for
 *    liveness and one refusal string — folding unverified vocabulary
 *    would guess — while AUTOFILL, SUPERSEDED and PLANNER_TICK rows
 *    are other feeds' contracts (the autofill event schema and the
 *    gap fold's tick spine).
 *  - The executor token is the first whitespace-separated word of the
 *    row's rest — the same attribution planner-failover applies to
 *    its failing rows — scrubbed and slugged for ids; pass rows
 *    attribute the same way so a recovered executor reads honestly.
 *    Counter rows like `LEADER fixups=N …` attribute to their first
 *    token, a pseudo-executor that can never fail and so never emits.
 *  - Recurring means days, not bursts: a cell emits only while its
 *    executor's in-window failures reach PLANNER_PASS_MIN_FAILURES
 *    across PLANNER_PASS_MIN_DAYS distinct UTC days — one bad
 *    afternoon or a single-day outage stays quiet.
 *  - The evidence carries no repository dimension — it describes
 *    this install's planner machinery. Items therefore emit only
 *    when the backlog target's repository name is 'phantom', the
 *    same last-segment rule the sibling fleet-evidence sources
 *    apply.
 *  - Dedup is downstream. Item ids key on the executor slug only —
 *    never counts or timestamps — so a refresh re-derives the same
 *    ids and appendUserBacklogItems adds only what is new; shifted
 *    tallies do not spawn twin items and a quiet window stops
 *    re-adding.
 *  - Every emitted prompt keeps the evidence framing: counts are
 *    quoted only as recorded, the run-log reason classification
 *    (usage-limit, auth-rejected, executor-fail) is named as the
 *    next read rather than guessed from the rc value, and the brief
 *    names the pinned ops-side hourly executor boundary — with the
 *    usual no-change escape when the window no longer reproduces or
 *    the cause lives outside this repository.
 */
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { dispatchEventsCandidates } from '../fleet/dispatch-events-path.js';
import { localTimestamp } from '../fleet/runs-parked-queue.js';
import { readLedgerTail } from '../router/outcomes.js';
import { scrubSecrets } from '../util/scrub.js';

/** Items one call may emit: at most one per executor cell. */
export const PLANNER_PASS_BACKLOG_MAX_ITEMS = 8;
const PLANNER_PASS_ITEM_HARD_MAX = 25;
/**
 * Evidence window: seven days, the same convention the sibling
 * fleet-evidence sources apply — long enough for a login that dies
 * every few days to recur inside it.
 */
export const PLANNER_PASS_WINDOW_HOURS = 168;
/**
 * Failed LEADER rows an executor needs inside the window before its
 * cell counts as recurring — the fleet's three-adverse-rows bar.
 */
export const PLANNER_PASS_MIN_FAILURES = 3;
/** Those failures must span at least this many separate UTC days — one bad day is an incident, not a pattern. */
export const PLANNER_PASS_MIN_DAYS = 2;
/** Bounded tail for dispatch-events.log — the sibling fleet folds read the same log at 8 MiB. */
const DISPATCH_EVENTS_TAIL_BYTES = 8 * 1024 * 1024;
/** The fleet's own repository label: planner evidence is this install's machinery, never another target's. */
const FLEET_REPO_NAME = 'phantom';
const HOUR_MS = 3_600_000;

/** The shared dispatch-events row shape planner-failover and fleet-brains parse. */
const EVENT_ROW = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}) ([A-Z][A-Z0-9_-]{0,63})(?: (.*))?$/;
/**
 * planner-failover.ts's LEADER_FAILED verbatim: the `rc=` shape marks
 * the failure, never the value — a usage-limit death was recorded
 * rc=0, so `LEADER codex rc=0` still fails while `LEADER codex ok`
 * and `LEADER fixups=N …` counter rows pass.
 */
const LEADER_FAILED = /^\S+\s+rc=/;

export interface PlannerPassItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Runs dir holding the dispatch-events candidates; $ASHLR_RUNS_DIR wins when set. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Most items one call emits (default PLANNER_PASS_BACKLOG_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Evidence window in hours (default PLANNER_PASS_WINDOW_HOURS). */
  windowHours?: number;
  /** Newest-bytes bound on the dispatch-events tail (default DISPATCH_EVENTS_TAIL_BYTES). */
  dispatchEventsLimit?: number;
  /** Clock anchoring the window (default: now). */
  now?: Date;
}

/** Per-executor recurrence tally over the in-window LEADER rows. */
export interface PlannerPassCell {
  /** The executor token exactly as the row recorded it (already scrubbed). */
  executor: string;
  /** Failed LEADER rows (`<token> rc=` shape) inside the window. */
  failures: number;
  /** Non-failure LEADER rows attributed to the same token inside the window. */
  passes: number;
  /** Distinct UTC days the failures fall on. */
  days: number;
  /** ISO of the earliest in-window failure; null when none. */
  firstFailureAt: string | null;
  /** ISO of the latest in-window failure; null when none. */
  lastFailureAt: string | null;
  /** ISO of the latest attributed pass; null when the executor never passed inside the window. */
  lastPassAt: string | null;
  /** True while no recorded pass is newer than the last failure — the streak reads as ongoing, ties count as failing. */
  stillFailing: boolean;
}

/** The fold's measured evidence; every count is over in-window LEADER rows only. */
export interface PlannerPassEvidence {
  /** 'known' when a dispatch-events candidate read; 'unknown' is no evidence, never a zero. */
  state: 'known' | 'unknown';
  windowHours: number;
  /** Which candidate file read and whether its retained tail dropped older lines. */
  source: { path: 'queue' | 'root' | null; truncated: boolean };
  /** LEADER rows parsed inside the window (failures plus passes). */
  leaderRows: number;
  /** Executors whose cells met the recurrence bars, failures descending then slug ascending. */
  cells: PlannerPassCell[];
}

/** The repository name both vocabularies record: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

/** Ledger-recorded executor tokens are unbounded log text; scrub, strip control characters and cap before they reach a prompt or an id. */
function executorText(token: string): string {
  const clean = scrubSecrets(token)
    .replace(/[\r\n\t]+/g, ' ')
    // eslint-disable-next-line no-control-regex -- ledger tokens must not carry control bytes into a prompt or an id.
    .replace(/[\x00-\x1f\x7f]+/g, '')
    .trim();
  return clean.slice(0, 60) || 'unknown';
}

/** Deterministic, readable slug for the executor cell; anything unexpected degrades to 'unknown' rather than leaking text. */
function executorSlug(token: string): string {
  const base = token.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
  return /^[a-z0-9]/.test(base) ? base : 'unknown';
}

/** One parsed in-window LEADER row: stamp, verdict and executor token. */
export interface PlannerLeaderRow { at: string; failed: boolean; executor: string }

/** LEADER rows inside the window; malformed lines, other kinds and off-window stamps are skipped. */
function parseLeaderRows(text: string, nowMs: number, sinceMs: number): PlannerLeaderRow[] {
  const rows: PlannerLeaderRow[] = [];
  for (const raw of text.split('\n')) {
    const line = raw.replace(/\r$/, '');
    if (!line) continue;
    const m = EVENT_ROW.exec(line);
    if (!m || m[3] !== 'LEADER') continue;
    const stamp = localTimestamp(`${m[1]} ${m[2]}`);
    if (!Number.isFinite(stamp.ms) || stamp.ms > nowMs || stamp.ms < sinceMs) continue;
    const rest = (m[4] ?? '').trim();
    rows.push({
      at: new Date(stamp.ms).toISOString(),
      failed: LEADER_FAILED.test(rest),
      executor: executorText(rest.split(/\s+/)[0] ?? ''),
    });
  }
  return rows;
}

/**
 * Pure: fold the parsed LEADER rows into per-executor recurrence
 * cells. `rows` are already window-clipped by parseLeaderRows; the
 * fold only tallies, applies the recurrence bars and orders the
 * cells. stillFailing is order-independent: it compares the newest
 * failure against the newest pass, never row position.
 */
export function foldPlannerPassEvidence(
  rows: readonly PlannerLeaderRow[],
  opts: { windowHours?: number; truncated?: boolean; source?: PlannerPassEvidence['source']['path'] } = {},
): PlannerPassEvidence {
  const byExecutor = new Map<string, { cell: PlannerPassCell; failDays: Set<string> }>();
  for (const row of rows) {
    let entry = byExecutor.get(row.executor);
    if (!entry) {
      entry = {
        cell: {
          executor: row.executor, failures: 0, passes: 0, days: 0,
          firstFailureAt: null, lastFailureAt: null, lastPassAt: null, stillFailing: false,
        },
        failDays: new Set<string>(),
      };
      byExecutor.set(row.executor, entry);
    }
    const cell = entry.cell;
    if (row.failed) {
      cell.failures += 1;
      entry.failDays.add(row.at.slice(0, 10));
      if (cell.firstFailureAt === null || row.at < cell.firstFailureAt) cell.firstFailureAt = row.at;
      if (cell.lastFailureAt === null || row.at > cell.lastFailureAt) cell.lastFailureAt = row.at;
    } else {
      cell.passes += 1;
      if (cell.lastPassAt === null || row.at > cell.lastPassAt) cell.lastPassAt = row.at;
    }
  }
  const cells = [...byExecutor.values()]
    .map(({ cell, failDays }) => ({
      ...cell,
      days: failDays.size,
      // No pass newer than the last failure reads as an ongoing streak;
      // a same-instant tie cannot prove recovery, so it counts as failing.
      stillFailing: cell.lastFailureAt !== null && (cell.lastPassAt === null || cell.lastPassAt <= cell.lastFailureAt),
    }))
    .filter((cell) => cell.failures >= PLANNER_PASS_MIN_FAILURES && cell.days >= PLANNER_PASS_MIN_DAYS)
    .sort((a, b) => b.failures - a.failures || executorSlug(a.executor).localeCompare(executorSlug(b.executor)));
  return {
    state: 'known',
    windowHours: opts.windowHours ?? PLANNER_PASS_WINDOW_HOURS,
    source: { path: opts.source ?? null, truncated: opts.truncated ?? false },
    leaderRows: rows.length,
    cells,
  };
}

const NO_CHANGE = 'If the window has rolled forward, the failures were a one-off outage the fleet recovered from, the planner slate or ORCH_OFF gate changed underneath, or the cause lives in the pinned ops-side hourly executor or the login credentials themselves — report no-change and name the evidence.';

/** The evidence pointers every prompt shares; the log, the row-shape authority and its existing readers are named so the session can reproduce them. */
const EVIDENCE = 'The evidence is the LEADER rows of queue/dispatch-events.log — falling back to dispatch-events.log — under the fleet runs directory (~/.ashlr-runs or $ASHLR_RUNS_DIR): `phm fleet planner-tick --apply` fires runPlannerPass (src/core/fleet/planner-run.ts), which appends `LEADER <executor> ok` on exit 0 and `LEADER <executor> rc=<code>` on a nonzero close, and the ops-side hourly executor writes the same kind. planner-failover.ts owns the row-shape convention — the `rc=` shape marks failure and the value is unreliable (a usage-limit death was recorded rc=0), so `LEADER fixups=N …` and `ok` rows are passes. `phm fleet brains` folds the same file\'s last-act liveness per brain, `phm fleet leader-health` reads the OPUS-LEADER streak, and readPlannerHealth classifies the newest failing streak\'s reason from the newest supervisor/run.*.log (usage-limit, auth-rejected, executor-fail).';

function coverageNote(ev: PlannerPassEvidence): string {
  return ev.source.truncated ? ' The retained dispatch-events tail dropped older lines, so the failure counts are lower bounds.' : '';
}

function plannerPassPrompt(ev: PlannerPassEvidence, cell: PlannerPassCell): string {
  const state = cell.stillFailing
    ? `No recorded pass is newer than the last failure (${cell.lastFailureAt}), so the streak reads as ongoing.`
    : `The newest recorded pass (${cell.lastPassAt}) postdates the last failure (${cell.lastFailureAt}), so the streak has recovered inside the window; the cell recorded ${cell.passes} non-failure LEADER row(s) in total.`;
  return [
    `Phantom's fleet planner keeps failing — executor '${cell.executor}' recorded ${cell.failures} failed planner passes (LEADER rc= rows) across ${cell.days} UTC days inside the ${ev.windowHours}-hour window, the self-improvement intake this backlog exists for.`,
    '',
    `First failure ${cell.firstFailureAt ?? 'unrecorded'}; latest ${cell.lastFailureAt ?? 'unrecorded'}. ${state}${coverageNote(ev)}`,
    '',
    EVIDENCE,
    '',
    `Find why the planner passes keep dying: the failure reason lives in the newest supervisor/run.*.log the pass wrote — readPlannerHealth already classifies it as usage-limit, auth-rejected or executor-fail — so start there rather than trusting the rc value. The suspects are the planner slate (src/core/fleet/planner-candidates.ts), the per-login env runPlannerPass merges, the prompt file it pipes to stdin, and ORCH_OFF / lane holds upstream of the spawn; the ops-side hourly executor that writes the same LEADER kind is pinned, Security-reviewed machinery this repo does not edit live, and credential or billing failures are owner-side — if the evidence resolves to those, report no-change and name it. ${NO_CHANGE}`,
  ].join('\n');
}

function plannerPassItem(slug: string, cell: PlannerPassCell, prompt: string, repo: string): CloudBacklogItem {
  return {
    id: `planner-pass-fail-${slug}`,
    title: `Fleet planner passes keep failing on ${cell.executor}`.slice(0, 200),
    prompt,
    area: 'fleet-planner',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for the planner-pass stream's recurring per-executor
 * failure evidence. Total: any read or fold failure yields no items
 * rather than throwing into discovery.
 */
export async function plannerPassBacklogItems(opts: PlannerPassItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const home = opts.homeDir ?? homedir();
    // Same precedence the sibling sources apply: explicit dir, then a
    // non-empty ASHLR_RUNS_DIR, then ~/.ashlr-runs — an empty env value
    // is no dir at all, never the process cwd.
    const envRuns = process.env['ASHLR_RUNS_DIR']?.trim();
    const runsDir = opts.runsDir ?? (envRuns !== undefined && envRuns !== '' ? envRuns : join(home, '.ashlr-runs'));
    const nowMs = (opts.now ?? new Date()).getTime();
    const windowHours = opts.windowHours ?? PLANNER_PASS_WINDOW_HOURS;
    const sinceMs = nowMs - windowHours * HOUR_MS;

    // The first readable dispatch-events candidate in the production
    // order, bounded tail — the same precedence readPlannerHealth and
    // fleet-brains apply, with the truncation flag kept for the
    // prompt's coverage note. The two logs are never merged.
    let text: string | null = null;
    let sourcePath: PlannerPassEvidence['source']['path'] = null;
    let truncated = false;
    for (const [index, path] of dispatchEventsCandidates(runsDir).entries()) {
      const tail = await readLedgerTail(path, opts.dispatchEventsLimit ?? DISPATCH_EVENTS_TAIL_BYTES);
      if (tail.state === 'read') {
        text = tail.text;
        sourcePath = index === 0 ? 'queue' : 'root';
        truncated = tail.truncated;
        break;
      }
    }
    if (text === null) return [];

    const rows = parseLeaderRows(text, nowMs, sinceMs);
    const evidence = foldPlannerPassEvidence(rows, { windowHours, truncated, source: sourcePath });
    const items = evidence.cells.map((cell) =>
      plannerPassItem(executorSlug(cell.executor), cell, plannerPassPrompt(evidence, cell), repo));
    const limit = Math.max(1, Math.min(opts.limit ?? PLANNER_PASS_BACKLOG_MAX_ITEMS, PLANNER_PASS_ITEM_HARD_MAX));
    return items.slice(0, limit);
  } catch {
    return [];
  }
}
