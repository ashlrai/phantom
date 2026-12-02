/**
 * Bounded launch-retry verdicts → self-improvement backlog items.
 *
 * RQ-QUEUERECOVERYQ8 replaced the launch path's unbounded requeue with a
 * bounded retry budget (contrib/mac/launch_precheck.py +
 * contrib/mac/dispatchd.py, pinned ops machinery): when a solo launch's
 * .dispatched inspection finds the launcher exited without 'launched '
 * in its output, classify_launch_failure() maps the launch tail and exit
 * status onto a fixed machine-readable reason — launch_timeout,
 * launch_interrupted, launch_script_error, local_backend_unavailable,
 * authentication, resource_exhausted, provider_unavailable — plus a
 * retryable flag (authentication is the one permanent class), and
 * launch_failure() receipts at most LAUNCH_MAX_ATTEMPTS (3) tries with
 * doubling LAUNCH_BACKOFF_S (120s) backoff into queue/launch-retries.json.
 * dispatchd's metric() then appends one verdict row per failed attempt:
 *
 *   {"event":"launch_failed","job":<job>,"reason":<label>,
 *    "class":"retryable"|"permanent","attempt":<n>,"max_attempts":3,
 *    "action":"retry"|"give_up","retry_at":<epoch-s|null>,
 *    "lane":<lane>?,"ts":<stamp>}
 *
 * action 'retry' requeues the line under backoff (launch_hold answers
 * 'wait' on later ticks); action 'give_up' drops it — launch_hold then
 * answers 'gave_up' and the claim loop removes the ready.tsv line
 * silently, so the give_up row is the only durable receipt that work was
 * permanently declined. The same verdicts also land as LAUNCH_RETRY /
 * LAUNCH_GAVE_UP / LAUNCH_INTERRUPTED text lines in
 * dispatch-events.log.
 *
 * Until now the rows' only readers consumed them for their own purposes
 * and none turned the verdicts into work: outcome-learning resolves the
 * attempt as closed non-breakage (src/core/routing/outcome-learning.ts),
 * the friction fold counts give_ups inside one blended requeues score
 * (src/core/fleet/friction.ts), feedback-cycle/skill-nudge/queue-counts/
 * visit-sync read them for queue mechanics, and `phm jobs lost`
 * (src/core/fleet/lost-launches.ts) counts only the launches that left
 * NO launch_failed row at all — the silent deaths its sibling feed owns.
 * A lane whose launches kept dying on authentication (permanent: the
 * first failure already gives up), a local backend that kept refusing
 * connections, or a provider that kept timing out therefore produced
 * recorded, classified, budgeted failure evidence that never became a
 * backlog item. launchRetryBacklogItems carries the same tail into
 * discoverBacklog.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. metrics/jobs.jsonl is read through readLedgerTail's
 *    bounded no-follow tail; nothing is written and no network is
 *    touched. A missing, unreadable or non-file ledger yields no items;
 *    a truncated tail is stated as a lower bound.
 *  - Rows count only under the writer's contract: the event name must
 *    resolve through the shared dialect to 'launch_failed', the job
 *    inside the ledger's own id shape, the reason inside the producer's
 *    fixed-label shape, the action inside {retry, give_up} — the two
 *    verdicts the receipt can carry — the lane inside the bounded
 *    lane-id shape when present, and the timestamp placeable inside the
 *    window. Malformed JSON lines and off-contract rows are skipped,
 *    never guessed; an unrecognized-but-wellformed reason keeps its own
 *    visible cell so producer vocabulary drift cannot hide.
 *  - Recurring means recorded across distinct jobs and days: a cell
 *    emits only at LAUNCH_RETRY_MIN_JOBS distinct job ids across
 *    LAUNCH_RETRY_MIN_DAYS distinct UTC days inside the window — one
 *    job's three attempts are one job, and one bad day never queues a
 *    session. The two action classes stay separate cells because they
 *    are different verdicts with different fixes: 'retry' rows are
 *    failures still inside the budget (the job requeues under backoff),
 *    'give-up' rows are the terminal verdicts (permanent class or the
 *    attempt cap — the ready line is then dropped for good).
 *  - Fleet machinery only: jobs.jsonl describes this install's
 *    dispatch machinery and the launch_failed row carries no repo
 *    column, so items emit only when the backlog target's repository
 *    name is 'phantom' — the same last-segment rule the sibling
 *    fleet-evidence sources apply.
 *  - Dedup is downstream: the item id hashes the cell identity
 *    (action kind + reason — never counts or timestamps), so a refresh
 *    re-derives the same id and a recovered cell simply stops re-adding.
 *  - Every emitted prompt keeps the evidence framing: counts are quoted
 *    only as recorded, example job ids must match the ledger's own id
 *    shape before they are quoted, lane/class/reason strings are
 *    validated or sanitized, and the brief names the pinned boundary
 *    plus the usual no-change escape.
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { ledgerAtMs, ledgerEventName, ledgerJobId, ledgerLane } from '../fleet/empty-cause.js';
import { readLedgerTail, ROUTER_OUTCOME_LEDGER_RELATIVE } from '../router/outcomes.js';

/** Items one call may emit; cells are bounded by action x reason diversity. */
export const LAUNCH_RETRY_MAX_ITEMS = 10;
const LAUNCH_RETRY_ITEM_HARD_MAX = 25;
/** A cell emits only at this many distinct job ids inside the window... */
export const LAUNCH_RETRY_MIN_JOBS = 3;
/** ...across at least this many distinct UTC days. */
export const LAUNCH_RETRY_MIN_DAYS = 2;
/** Evidence window: the sibling fleet-evidence convention. */
export const LAUNCH_RETRY_WINDOW_HOURS = 168;
/** Newest-bytes bound retained from the append-only jobs ledger — the same tail the sibling jobs-ledger feeds read. */
export const LAUNCH_RETRY_LEDGER_LIMIT = 8 * 1024 * 1024;
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** The fleet's own repository label: launch-retry evidence is this install's machinery, never another target's. */
const FLEET_REPO_NAME = 'phantom';
/** Lane identifiers the producer writes — the same bounded shape outcomes.ts applies to wall lanes. */
const LANE = /^[A-Za-z0-9][A-Za-z0-9._@-]{0,63}$/;
/** The job-id shape a row must carry to be attributable; a looser prompt-safe shape gates quoting. */
const LEDGER_JOB_ID = /^[A-Za-z0-9._-]{1,90}$/;
const SAFE_JOB_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/**
 * The producer's fixed-label reason shape (launch_precheck.py's
 * _LAUNCH_REASONS plus its launch_timeout / launch_interrupted /
 * launch_script_error fallbacks — all lowercase snake labels). A
 * well-formed reason outside the currently known set still counts: the
 * vocabulary is producer-owned and may grow, and drift stays visible as
 * its own cell rather than being silently dropped.
 */
const REASON = /^[a-z][a-z0-9_]{0,63}$/;
/** The class vocabulary the receipt carries; anything else reads as unrecorded. */
const LAUNCH_RETRY_CLASSES: ReadonlySet<string> = new Set(['retryable', 'permanent']);
/** Example job ids and recorded lane tallies quoted per cell inside one prompt. */
const MAX_EXAMPLE_JOBS = 3;
const MAX_PROMPT_TALLIES = 4;

export interface LaunchRetryItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Runs dir holding metrics/jobs.jsonl; $ASHLR_RUNS_DIR wins when set. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Evidence window in hours (default LAUNCH_RETRY_WINDOW_HOURS). */
  windowHours?: number;
  /** Newest-bytes bound on the jobs-ledger tail (default LAUNCH_RETRY_LEDGER_LIMIT). */
  ledgerLimit?: number;
  /** Most items one call emits (default LAUNCH_RETRY_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Clock anchoring the window (default: now). */
  now?: Date;
}

/** The receipt's two verdicts: a failure still inside the retry budget vs the terminal give-up. */
export type LaunchRetryKind = 'retry' | 'give-up';

export interface LaunchRetryTally {
  /** Sanitized recorded text (a lane label or a class label). */
  text: string;
  count: number;
}

/** One recurring cell: an (action kind, reason) group of distinct jobs. */
export interface LaunchRetryCell {
  /** The receipt's action verdict: 'retry' (requeued under backoff) or 'give-up' (line dropped). */
  kind: LaunchRetryKind;
  /** The producer's machine-readable failure label. */
  reason: string;
  /** Distinct job ids inside the window — the recurring count. */
  jobs: number;
  /** Distinct UTC days the cell's rows span inside the window. */
  days: number;
  /** Total valid rows folded into the cell. */
  rows: number;
  /** Recorded lane labels, most frequent first (capped at MAX_PROMPT_TALLIES). */
  lanes: LaunchRetryTally[];
  /** Recorded class labels (retryable/permanent/unrecorded), most frequent first. */
  classes: LaunchRetryTally[];
  /** Highest attempt number recorded on the cell's rows; null when none carried a usable one. */
  maxAttempt: number | null;
  /** Up to MAX_EXAMPLE_JOBS prompt-safe job ids. */
  examples: string[];
  /** ISO bounds of the cell's recorded rows; null when none carried a usable timestamp. */
  firstSeen: string | null;
  lastSeen: string | null;
}

/** The repository name the fleet machinery records: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

function dayOf(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

interface LaunchRetryRow {
  kind: LaunchRetryKind;
  reason: string;
  lane: string;
  failureClass: string;
  attempt: number | null;
  job: string;
}

const boundedInt = (value: unknown): number | null =>
  typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 99 ? value : null;

/**
 * Validate one ledger row under the producer's contract. Returns null
 * when the row is not a usable launch-failure verdict: the event name
 * must resolve through the shared dialect to 'launch_failed', the job
 * inside the ledger's id shape, the reason inside the fixed-label
 * shape, and the action inside the receipt's two-verdict vocabulary.
 * The class, attempt and lane fields are optional evidence — absent or
 * malformed values read as unrecorded, never guessed.
 */
function parseLaunchRetryRow(row: Record<string, unknown>): LaunchRetryRow | null {
  if (ledgerEventName(row) !== 'launch_failed') return null;
  const job = ledgerJobId(row);
  if (job === null || !LEDGER_JOB_ID.test(job)) return null;
  const reason = row['reason'];
  if (typeof reason !== 'string' || !REASON.test(reason)) return null;
  const action = row['action'];
  const kind: LaunchRetryKind | null = action === 'retry' ? 'retry' : action === 'give_up' ? 'give-up' : null;
  if (kind === null) return null;
  const laneRaw = ledgerLane(row);
  const lane = laneRaw !== null && LANE.test(laneRaw) ? laneRaw : 'unknown';
  const failureClassRaw = row['class'];
  const failureClass = typeof failureClassRaw === 'string' && LAUNCH_RETRY_CLASSES.has(failureClassRaw)
    ? failureClassRaw : 'unrecorded';
  return { kind, reason, lane, failureClass, attempt: boundedInt(row['attempt']), job };
}

function bump(map: Map<string, number>, key: string): void {
  map.set(key, (map.get(key) ?? 0) + 1);
}

function tallyOf(map: Map<string, number>): LaunchRetryTally[] {
  return [...map.entries()]
    .map(([text, count]) => ({ text, count }))
    .sort((a, b) => b.count - a.count || a.text.localeCompare(b.text))
    .slice(0, MAX_PROMPT_TALLIES);
}

/**
 * Pure: fold jobs.jsonl text into per-(kind, reason) cells.
 * Rows are validated under the producer's contract; rows whose
 * timestamp cannot be placed inside [nowMs - windowMs, nowMs] never
 * reach a cell. `jobs` is distinct job ids — the recurring measure —
 * while `rows` keeps the raw record count.
 */
export function foldLaunchRetryCells(text: string, nowMs: number, windowMs: number): LaunchRetryCell[] {
  const cells = new Map<string, {
    kind: LaunchRetryKind;
    reason: string;
    jobIds: Set<string>;
    rows: number;
    days: Set<string>;
    lanes: Map<string, number>;
    classes: Map<string, number>;
    maxAttempt: number | null;
    examples: string[];
    firstMs: number | null;
    lastMs: number | null;
  }>();
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    // Cheap prefilter: launch_failed receipts are a minority of rows.
    if (!line.includes('"launch_failed"')) continue;
    let row: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(line);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      row = parsed as Record<string, unknown>;
    } catch { continue; }
    const parsed = parseLaunchRetryRow(row);
    if (parsed === null) continue;
    const ms = ledgerAtMs(row);
    if (ms === null || ms > nowMs || ms < nowMs - windowMs) continue;
    const key = `${parsed.kind}:${parsed.reason}`;
    let cell = cells.get(key);
    if (cell === undefined) {
      cell = { kind: parsed.kind, reason: parsed.reason,
        jobIds: new Set(), rows: 0, days: new Set(),
        lanes: new Map(), classes: new Map(), maxAttempt: null,
        examples: [], firstMs: null, lastMs: null };
      cells.set(key, cell);
    }
    cell.rows += 1;
    cell.jobIds.add(parsed.job);
    cell.days.add(dayOf(ms));
    bump(cell.lanes, parsed.lane);
    bump(cell.classes, parsed.failureClass);
    if (parsed.attempt !== null) cell.maxAttempt = cell.maxAttempt === null ? parsed.attempt : Math.max(cell.maxAttempt, parsed.attempt);
    if (SAFE_JOB_ID.test(parsed.job)
        && cell.examples.length < MAX_EXAMPLE_JOBS && !cell.examples.includes(parsed.job)) {
      cell.examples.push(parsed.job);
    }
    cell.firstMs = cell.firstMs === null ? ms : Math.min(cell.firstMs, ms);
    cell.lastMs = cell.lastMs === null ? ms : Math.max(cell.lastMs, ms);
  }
  return [...cells.values()]
    .map((cell) => ({
      kind: cell.kind,
      reason: cell.reason,
      jobs: cell.jobIds.size,
      days: cell.days.size,
      rows: cell.rows,
      lanes: tallyOf(cell.lanes),
      classes: tallyOf(cell.classes),
      maxAttempt: cell.maxAttempt,
      examples: cell.examples,
      firstSeen: cell.firstMs === null ? null : new Date(cell.firstMs).toISOString(),
      lastSeen: cell.lastMs === null ? null : new Date(cell.lastMs).toISOString(),
    }))
    .sort((a, b) => b.jobs - a.jobs || a.kind.localeCompare(b.kind) || a.reason.localeCompare(b.reason));
}

const NO_CHANGE = 'If the window has rolled forward, the failures were a transient host or provider state that has since cleared, they trace to deliberate operator state (a lane parked on a metered seat, a maintenance pause, a local backend intentionally stopped) or owner-only causes — credentials, billing, host disk — report no-change and name the evidence.';

/** The evidence pointers every prompt shares; the pinned boundary and the sibling readers are named so the session can reproduce the fold. */
const EVIDENCE = 'The evidence is metrics/jobs.jsonl under the fleet runs directory (~/.ashlr-runs or $ASHLR_RUNS_DIR): dispatchd\'s launch_failed() path (contrib/mac/dispatchd.py driving contrib/mac/launch_precheck.py) appends one {"event":"launch_failed","job","reason","class","attempt","max_attempts","action","retry_at","lane"?,"ts"} row per classified solo-launch failure — the reason comes from classify_launch_failure()\'s fixed labels, the class from its retryable flag (authentication is permanent), the action from launch_failure()\'s bounded verdict (retry requeues under 120s-doubling backoff up to LAUNCH_MAX_ATTEMPTS=3; give_up drops the ready line, after which launch_hold answers \'gave_up\' and later ticks remove it silently). The live retry state sits in queue/launch-retries.json and the same verdicts appear as LAUNCH_RETRY / LAUNCH_GAVE_UP / LAUNCH_INTERRUPTED lines in dispatch-events.log. The classifier, the budget, the backoff and the hold gate are pinned, Security-reviewed ops machinery in contrib/mac that agents never edit live; source changes there still need Security review and re-pin before install. The rows\' existing readers consume them for their own purposes — outcome-learning resolves the attempt as closed non-breakage, the friction fold counts give_ups inside one blended score, and `phm jobs lost` counts only launches that left NO launch_failed row — this feed is the backlog fold they never had.';

/** Per-reason meaning and hunt text: what the classifier matched and where the cause can live. */
const REASON_TEXT: Record<string, { what: string; hunt: string }> = {
  authentication: {
    what: 'authentication failures — the launcher\'s output matched an auth pattern (401/403, unauthorized, invalid key, not logged in), which classify_launch_failure marks permanent, so the first failure already gives up with no retry spent',
    hunt: 'whether the lane\'s provider credentials actually broke (usage readings, auth-backoff events and lane holds should agree) or the match fired on job output that merely quotes auth errors, whether work keeps routing onto a lane whose seat cannot authenticate, and whether this repository\'s lane placement or credential-health evidence should steer around it — the credentials themselves are owner-only',
  },
  local_backend_unavailable: {
    what: 'local-backend-unavailable failures — the launcher could not reach the loopback model backend (127.0.0.1:8123 / localhost:8123 / connection refused), the codex-local and omlx lanes\' own service',
    hunt: 'whether the local model service was actually down (host-load history, the codex-local health probe dispatchd runs each tick, and LOCAL_HEALTH evidence) or the match fired on unrelated refused-connection text, whether launches kept being offered to a lane whose backend was dark, and whether lane admission in this repository should hold codex-local/omlx work while the backend is unhealthy',
  },
  resource_exhausted: {
    what: 'resource-exhausted failures — the host refused the launch (cannot fork, cannot allocate memory, errno 11/12/35, too many processes, no space left on device)',
    hunt: 'whether the host genuinely hit its process/memory/disk ceiling (queue/host-load-history.jsonl, the swapout-rate ledger and the disk folds carry the same window) or a transient fork spike was misclassified, and whether this repository\'s launch pacing or concurrency evidence should throttle earlier — the concurrency AIMD ledger records its own cap decisions beside these rows',
  },
  provider_unavailable: {
    what: 'provider-unavailable failures — the provider endpoint failed (429/502/503/504, rate limit, quota, overloaded, timed out, connection reset/aborted)',
    hunt: 'whether the provider\'s weather kept breaking launches across the window (usage readings and pool-detection receipts name the same walls) or one job\'s output kept matching the patterns, and whether this repository\'s routing or lane-placement evidence should prefer seats with headroom while the endpoint stays unreliable',
  },
  launch_timeout: {
    what: 'launch-timeout failures — the launcher exited 124, the run marker\'s own timeout firing before the agent could start',
    hunt: 'whether launches genuinely take longer than the marker allows (slow shared-clone fetches, a wedged launcher step) or the timeout is misfiring on a fast failure, and whether the launch path\'s own pacing evidence in this repository should name the slow step — the per-job .launch file and wall_s on neighbouring rows are the evidence',
  },
  launch_interrupted: {
    what: 'launch-interrupted failures — empty launch output and no .base, the dispatcher going away mid-launch; the first retry requeues with zero backoff because nothing was attempted',
    hunt: 'whether dispatchd itself kept restarting or dying mid-tick (dispatchd.log sweep failures and the dispatchd-health feed own that stream) or host kills (memory pressure, watchdogs) keep catching launches, and whether this repository\'s fleet-side detectors should treat repeated interruptions as an availability signal rather than per-job bad luck',
  },
  launch_script_error: {
    what: 'launch-script-error failures — the launcher produced output matching no classified pattern, the fallback bucket for unrecognized launch deaths',
    hunt: 'what the .launch tails actually recorded — the reason is unclassified by construction, so the per-job <ID>.launch files under the runs dir are the evidence — and whether a recurring shape (one repo\'s spec, one lane\'s wrapper, one prompt feature) should get its own classifier label upstream or a fix in this repository',
  },
};

function reasonText(reason: string): { what: string; hunt: string } {
  return REASON_TEXT[reason] ?? {
    what: `failures classified '${reason}' — a reason label outside the feed's known set, possibly producer vocabulary that grew`,
    hunt: 'what launch_precheck.py\'s classifier now emits for that label and which side owns the cause — the vocabulary is pinned ops machinery, so an unrecognized recurring reason is itself the finding to report',
  };
}

function tallyText(tallies: readonly LaunchRetryTally[]): string {
  return tallies.map((t) => `'${t.text}' ×${t.count}`).join(', ');
}

function seenText(cell: LaunchRetryCell): string {
  if (cell.firstSeen === null || cell.lastSeen === null) return '';
  return cell.firstSeen === cell.lastSeen
    ? ` Recorded ${cell.firstSeen}.`
    : ` Recorded ${cell.firstSeen} through ${cell.lastSeen}.`;
}

function examplesText(cell: LaunchRetryCell): string {
  return cell.examples.length === 0 ? '' : ` Example job ids: ${cell.examples.join(', ')}.`;
}

function attemptText(cell: LaunchRetryCell): string {
  return cell.maxAttempt === null ? '' : ` Highest recorded attempt: ${cell.maxAttempt}.`;
}

function retryPrompt(cell: LaunchRetryCell, truncated: boolean): string {
  const reason = reasonText(cell.reason);
  return [
    `Phantom's launch path keeps failing inside the retry budget on '${cell.reason}' — ${cell.jobs} distinct job(s) recorded retry verdicts across the window (${cell.rows} launch_failed row(s)), the self-improvement work this backlog exists for.`,
    '',
    `Each row is dispatchd's classified verdict that a solo launch died before the agent started: ${reason.what}. A 'retry' action means the job requeued under the bounded backoff (120s doubling, at most 3 attempts per launch-retries.json key) — the work survives, but the same failure keeps recurring across jobs and days, which is exactly what the budget was built to absorb one-off.${seenText(cell)}${examplesText(cell)}${attemptText(cell)}`,
    '',
    `Recorded lanes: ${cell.lanes.length === 0 ? 'none' : tallyText(cell.lanes)}. Recorded classes: ${cell.classes.length === 0 ? 'none' : tallyText(cell.classes)}.`,
    '',
    EVIDENCE,
    '',
    ...(truncated ? ['The jobs-ledger read is a bounded newest-bytes tail, so these counts are a lower bound — older verdicts may exist beyond the retained window.', ''] : []),
    `Find which side owns the cause: ${reason.hunt}. Fix what lives here — for example routing or lane-admission evidence in src/core/routing/ and src/core/fleet/ that should weigh these verdicts, a detector that should distrust failure text the surrounding evidence contradicts, or queue/job lifecycle code that should record richer terminal evidence. If the cause is pinned ops machinery, host state or owner-only — report no-change and name the evidence. ${NO_CHANGE}`,
  ].join('\n');
}

function giveUpPrompt(cell: LaunchRetryCell, truncated: boolean): string {
  const reason = reasonText(cell.reason);
  return [
    `Phantom's launch path keeps giving up on '${cell.reason}' — ${cell.jobs} distinct job(s) recorded terminal give-up verdicts across the window (${cell.rows} launch_failed row(s)), the self-improvement work this backlog exists for.`,
    '',
    `Each row is dispatchd's classified verdict that a solo launch died before the agent started AND the bounded retry budget is spent: ${reason.what}. A 'give_up' action means the ready line was dropped — on permanent-class reasons (authentication) the first failure already gives up, on retryable reasons the attempt cap (3) was reached — and launch_hold then answers 'gave_up' on every later tick, so the job is silently removed from ready.tsv and its work is gone unless someone re-queues it under a changed prompt (a new park key resets the budget). Recurring give-ups are lost work, not flaky launches.${seenText(cell)}${examplesText(cell)}${attemptText(cell)}`,
    '',
    `Recorded lanes: ${cell.lanes.length === 0 ? 'none' : tallyText(cell.lanes)}. Recorded classes: ${cell.classes.length === 0 ? 'none' : tallyText(cell.classes)}.`,
    '',
    EVIDENCE,
    '',
    ...(truncated ? ['The jobs-ledger read is a bounded newest-bytes tail, so these counts are a lower bound — older verdicts may exist beyond the retained window.', ''] : []),
    `Find which side owns the cause and whether the dropped work should come back: ${reason.hunt}. Check queue/launch-retries.json for the live gave_up entries and whether the same job ids keep being re-admitted under fresh prompts only to give up again — a re-admission loop is itself a finding this repository's queue/dedupe code can fix. Fix what lives here; if the cause is pinned ops machinery, host state or owner-only — report no-change and name the evidence. ${NO_CHANGE}`,
  ].join('\n');
}

function launchRetryItem(cell: LaunchRetryCell, repo: string, truncated: boolean): CloudBacklogItem {
  const id = `fleet-launch-${cell.kind === 'give-up' ? 'give-up' : 'retry'}-${createHash('sha256').update(`launch-retry:${cell.kind}:${cell.reason}`).digest('hex').slice(0, 16)}`;
  const title = cell.kind === 'give-up'
    ? `Fleet launches keep giving up on '${cell.reason}' — work is being dropped`.slice(0, MAX_TITLE_CHARS)
    : `Fleet launches keep failing and retrying on '${cell.reason}'`.slice(0, MAX_TITLE_CHARS);
  return {
    id,
    title,
    prompt: cell.kind === 'give-up' ? giveUpPrompt(cell, truncated) : retryPrompt(cell, truncated),
    area: 'launch-retries',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for the jobs ledger's recurring launch-failure verdict
 * cells. Total: any read or fold failure yields no items rather than
 * throwing into discovery.
 */
export async function launchRetryBacklogItems(opts: LaunchRetryItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const home = opts.homeDir ?? homedir();
    // Same precedence the sibling jobs-ledger feeds apply: explicit dir,
    // then a non-empty ASHLR_RUNS_DIR, then ~/.ashlr-runs — an empty env
    // value is no dir at all, never the process cwd.
    const envRuns = process.env['ASHLR_RUNS_DIR']?.trim();
    const runsDir = opts.runsDir ?? (envRuns !== undefined && envRuns !== '' ? envRuns : join(home, '.ashlr-runs'));
    const jobsPath = join(runsDir, ROUTER_OUTCOME_LEDGER_RELATIVE);
    const nowMs = (opts.now ?? new Date()).getTime();
    const read = await readLedgerTail(jobsPath, opts.ledgerLimit ?? LAUNCH_RETRY_LEDGER_LIMIT);
    if (read.state !== 'read') return [];
    const windowMs = (opts.windowHours ?? LAUNCH_RETRY_WINDOW_HOURS) * 3_600_000;
    const cells = foldLaunchRetryCells(read.text, nowMs, windowMs)
      .filter((cell) => cell.jobs >= LAUNCH_RETRY_MIN_JOBS && cell.days >= LAUNCH_RETRY_MIN_DAYS);
    const limit = Math.max(1, Math.min(opts.limit ?? LAUNCH_RETRY_MAX_ITEMS, LAUNCH_RETRY_ITEM_HARD_MAX));
    return cells.slice(0, limit).map((cell) => launchRetryItem(cell, repo, read.truncated));
  } catch {
    return [];
  }
}
