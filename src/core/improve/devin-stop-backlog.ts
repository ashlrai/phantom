/**
 * Devin overage hard-stop verdicts → self-improvement backlog items.
 *
 * contrib/mac/host-integration/devin-overage-stop.py is the fleet's
 * fail-closed billing guard (Security -sec): after a Devin lane job
 * finishes, its scan classifies the bounded job-log tail for real
 * overage / billing / quota / plan-exhaustion / auto-recharge patterns
 * (never rate-limit or token-usage prose — the _NEVER filter drops
 * those lines first). On a hit, apply() holds the devin and
 * devin-flash lanes in queue/slots.json (target 0, held_by
 * 'devin-overage-stop', held_reason the reason id — ceiling and
 * hard_cap untouched), writes queue/DEVIN_STOP once (O_EXCL — one
 * stop episode per file lifetime), and appends ONE row to the
 * runs-ROOT <runs>/dispatch-events.log:
 *
 *   YYYY-MM-DD HH:MM:SS DEVIN_STOP reason=<reason-id> job=<job-id>
 *
 * _log_reason fires only on the NEW-stop path: an already-stopped
 * apply re-asserts the slot holds but appends no row, so each journal
 * row is one distinct stop episode — the moment the fleet's Devin
 * lanes were frozen for billing evidence — never a per-tick repeat.
 * The reason vocabulary is closed at the classifier's eight ids
 * (devin_buy_more, devin_acu_purchase, devin_auto_recharge,
 * devin_overage, devin_billing, devin_acu_exhausted,
 * devin_weekly_quota, devin_plan_exhausted); the job token is the
 * triggering job's id or the literal 'invalid' when the argv job
 * failed the writer's JID shape.
 *
 * Until now the family had no reader: the held lane state lives only
 * in slots.json (current state, no history — the lane-capacity fold
 * owns the SLOTS/LANE_HOLD ev lines this stop never emits, since it
 * writes slots.json directly under dispatchd.lock), usage-live-alerts
 * and spend-budget fold the usage readings journals, and rate-limit
 * folds the provider backoff verdicts — but the stop EPISODES
 * themselves, which billing pattern tripped the guard, on which job,
 * and how often across days, had no fold. A fleet that keeps hitting
 * Devin billing walls — spend pacing, seat routing, weekly-capacity
 * tracking or model-cap calibration this repository owns — never
 * became work.
 * devinStopBacklogItems carries the same tail into discoverBacklog.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. The runs-root dispatch-events.log is read once through
 *    readLedgerTail's bounded no-follow tail; nothing is written and
 *    no network is touched. A missing, unreadable or oversized-tail-
 *    miss yields no items. The candidate-order trap applies: the
 *    planner-side queue/dispatch-events.log is a DIFFERENT stream —
 *    this feed reads the runs-root file the stop script appends to.
 *  - Rows count only under the writer's contract: a parseable
 *    'YYYY-MM-DD HH:MM:SS' stamp inside the window (the log's local
 *    wall time read as UTC, the same convention the sibling
 *    dispatch-events.log folds apply), the DEVIN_STOP verb, and a
 *    body inside the pinned 'reason=<id> job=<id>' grammar — the
 *    reason in the writer's REASON shape, the job in its JID shape or
 *    the literal 'invalid'. A timestamped DEVIN_STOP row whose body
 *    fails the grammar lands in the 'unrecognized' drift cell so
 *    writer drift stays visible; rows whose stamp or job token fail
 *    count malformed, never guessed. Non-DEVIN_STOP verbs are other
 *    feeds' evidence and are skipped.
 *  - Recurring means recorded across days: each cell — one per
 *    recorded reason id, plus the drift bucket — emits only at
 *    DEVIN_STOP_MIN_ROWS recorded episodes across
 *    DEVIN_STOP_MIN_DAYS distinct UTC days inside the window. Each
 *    row is a whole fleet stop, so two episodes on separate days
 *    already prove recurrence where a per-candidate skip needs
 *    more; a same-day pair is one incident, not a pattern.
 *  - Per-cell context stays honest: distinct triggering job ids
 *    (the 'invalid' token is recorded but never counted as a job —
 *    it is the writer's own absence marker), jobs recorded on two or
 *    more episodes, and up to three example job ids are quoted so a
 *    prompt can say whether one job's output keeps tripping the
 *    classifier or many do.
 *  - Truncation is stated, never hidden: when the bounded tail cuts
 *    older rows, every prompt says the counts are a lower bound.
 *  - Fleet machinery only: the journal describes this install's
 *    dispatch machinery and carries no repo column, so items emit
 *    only when the backlog target's repository name is 'phantom' —
 *    the same last-segment rule the sibling fleet-evidence sources
 *    apply. Dedup is downstream: the item id hashes the reason cell
 *    only (never counts, jobs or timestamps), so a refresh re-derives
 *    the same id while the pattern persists and a quiet window
 *    simply stops re-adding.
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { readLedgerTail } from '../router/outcomes.js';
import { scrubSecrets } from '../util/scrub.js';

/** Items one call may emit; cells are bounded by the closed reason vocabulary. */
export const DEVIN_STOP_MAX_ITEMS = 8;
const DEVIN_STOP_ITEM_HARD_MAX = 25;
/** Evidence window: the sibling fleet-evidence convention. */
export const DEVIN_STOP_WINDOW_HOURS = 168;
/**
 * Bounded tail of the append-only journal — the same 8 MiB the sibling
 * fleet folds (ready-skip, disk-guard, queue-gate, lane-capacity,
 * route-journal, ready-lock, remap, devin-route, reap-timeout) read
 * this log at. At the observed dispatch cadence that covers several
 * days of ticks; prompts state any truncation as a lower bound.
 */
export const DEVIN_STOP_TAIL_BYTES = 8 * 1024 * 1024;
/**
 * Recorded episodes one cell needs inside the window. Each row is a
 * whole fleet stop — devin and devin-flash held at target 0 — so two
 * episodes already prove recurrence; the sibling per-candidate folds'
 * three-row bar would demand a third billing incident before the
 * pattern could ever surface.
 */
export const DEVIN_STOP_MIN_ROWS = 2;
/** …spread across at least this many distinct UTC days (a same-day pair is one incident). */
export const DEVIN_STOP_MIN_DAYS = 2;
/** Journal path under the runs dir: the runs-ROOT file the stop script appends to (never queue/dispatch-events.log, a different stream). */
export const DEVIN_STOP_EVENTS_RELATIVE = 'dispatch-events.log';
/** The fleet's own repository label: stop evidence is this install's machinery, never another target's. */
const FLEET_REPO_NAME = 'phantom';
/** The writer's JID contract for the triggering job token. */
const JOB_ID = /^[A-Za-z0-9._-]{1,80}$/;
/** The literal the writer substitutes when the argv job fails JID. */
const JOB_INVALID = 'invalid';
/** The stricter prompt-safe job-id shape used for quoted examples. */
const SAFE_JOB_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** Example job ids quoted per cell inside one prompt. */
const MAX_EXAMPLE_JOBS = 3;
/** Per-sample character cap inside a prompt (bodies are already single-line). */
const MAX_SAMPLE_CHARS = 160;
/** Recorded reason ids are bounded before they key a cell or reach a prompt. */
const MAX_REASON_CHARS = 64;

/** Recorded free-text fields are unbounded; flatten, scrub and cap before display. */
const fieldText = (value: string, max: number): string =>
  scrubSecrets(value).replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, max);

export interface DevinStopItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Runs dir holding dispatch-events.log; $ASHLR_RUNS_DIR wins when absolute, else ~/.ashlr-runs. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Evidence window in hours (default DEVIN_STOP_WINDOW_HOURS). */
  windowHours?: number;
  /** Journal override (default: <runsDir>/dispatch-events.log). */
  journalPath?: string;
  /** Most items one call emits (default DEVIN_STOP_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Clock anchoring the window (default: now). */
  now?: Date;
}

/** One recurring cell: a recorded reason's stop episodes, its distinct jobs and bounds. */
export interface DevinStopCell {
  /** '<reason>' for typed cells, 'fleet:unrecognized' for the drift bucket. */
  cellKey: string;
  /** The recorded reason id; null on the drift cell. */
  reason: string | null;
  /** Total valid rows folded into the cell. */
  rows: number;
  /** Distinct UTC days the cell's rows span inside the window. */
  days: number;
  /** Distinct triggering job ids inside the window ('invalid' never counts). */
  jobs: number;
  /** Jobs recorded on two or more episodes — the repeat-offender measure. */
  repeatJobs: number;
  /** Episodes whose job token was the writer's 'invalid' absence marker. */
  invalidJobs: number;
  /** Up to MAX_EXAMPLE_JOBS prompt-safe job ids, most-recorded first. */
  examples: string[];
  /** Up to MAX_SAMPLE_CHARS-capped recorded bodies on the drift cell; empty on typed cells. */
  samples: string[];
  /** ISO bounds of the cell's recorded rows; null when none carried a usable timestamp. */
  firstSeen: string | null;
  lastSeen: string | null;
}

export interface DevinStopFold {
  cells: DevinStopCell[];
  /** Timestamped DEVIN_STOP rows whose body failed the event/job contract. */
  malformedLines: number;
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
 * ready-skip-backlog.ts and the other dispatch-events.log folds apply
 * to this journal.
 */
function eventMs(date: string, clock: string): number {
  if (!/^(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d$/.test(clock)) return NaN;
  const ms = Date.parse(date + 'T' + clock + 'Z');
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === date ? ms : NaN;
}

// ---------------------------------------------------------------------------
// Fold — one pass over the journal tail
// ---------------------------------------------------------------------------

const LINE = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}) (.*)$/;
/** The writer's pinned body grammar: 'reason=<id> job=<id-or-invalid>' — nothing else. */
const STOP_BODY = /^reason=([a-z][a-z0-9_]{1,40}) job=(\S+)$/;

interface ParsedRow {
  ms: number;
  /** The recorded reason id for typed rows; null on drift. */
  reason: string | null;
  /** The recorded job token ('invalid' allowed); null on drift. */
  job: string | null;
  /** The recorded body after the verb — kept verbatim (bounded) as drift evidence. */
  body: string;
}

/**
 * Parse one journal line's post-timestamp remainder into a stop row.
 * Returns null when the line is not a DEVIN_STOP event at all,
 * 'malformed' when it carries the verb but fails the stamp/body
 * contract, a typed ParsedRow for the pinned grammar, and a
 * reason-null ParsedRow for a body outside it so pinned-writer drift
 * stays visible.
 */
function parseRow(rest: string, ms: number): ParsedRow | 'malformed' | null {
  const sp = rest.indexOf(' ');
  const verb = sp === -1 ? rest : rest.slice(0, sp);
  if (verb !== 'DEVIN_STOP') return null;
  const body = sp === -1 ? '' : rest.slice(sp + 1);
  // A bare verb or a whitespace-only body is corrupt content — the same
  // malformed accounting the sibling folds apply to empty bodies.
  if (body.trim() === '') return 'malformed';
  const drift = (): ParsedRow => ({ ms, reason: null, job: null, body });
  const m = STOP_BODY.exec(body);
  if (m === null) return drift();
  const job = m[2]!;
  // The writer substitutes the literal 'invalid' for a job that fails
  // its JID shape; anything else outside JID is pinned-writer drift.
  if (job !== JOB_INVALID && !JOB_ID.test(job)) return drift();
  return { ms, reason: m[1]!, job, body };
}

interface Acc {
  jobRows: Map<string, number>;
  invalidJobs: number;
  days: Set<string>;
  rows: number;
  samples: string[];
  firstMs: number | null;
  lastMs: number | null;
}

const newAcc = (): Acc => ({
  jobRows: new Map(), invalidJobs: 0, days: new Set(), rows: 0,
  samples: [], firstMs: null, lastMs: null,
});

/** Record one row: bump tallies, keep bounded distinct samples, track the UTC day and time bounds. */
const touch = (acc: Acc, ms: number, job: string | null, body: string, keepSample: boolean): void => {
  acc.rows += 1;
  acc.days.add(dayOfMs(ms));
  if (job === JOB_INVALID) acc.invalidJobs += 1;
  else if (job !== null) acc.jobRows.set(job, (acc.jobRows.get(job) ?? 0) + 1);
  if (keepSample && acc.samples.length < MAX_EXAMPLE_JOBS && !acc.samples.includes(body)) {
    acc.samples.push(body === '' ? '(none)' : fieldText(body, MAX_SAMPLE_CHARS));
  }
  acc.firstMs = acc.firstMs === null ? ms : Math.min(acc.firstMs, ms);
  acc.lastMs = acc.lastMs === null ? ms : Math.max(acc.lastMs, ms);
};

/** Up to MAX_EXAMPLE_JOBS prompt-safe job ids, most-recorded first (ties keep first-seen order). */
function exampleJobs(jobRows: Map<string, number>): string[] {
  return [...jobRows.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([job]) => job)
    .filter((job) => SAFE_JOB_ID.test(job))
    .slice(0, MAX_EXAMPLE_JOBS);
}

const toCell = (cellKey: string, reason: string | null, acc: Acc): DevinStopCell => {
  let repeatJobs = 0;
  for (const count of acc.jobRows.values()) if (count >= 2) repeatJobs += 1;
  return {
    cellKey,
    reason,
    rows: acc.rows,
    days: acc.days.size,
    jobs: acc.jobRows.size,
    repeatJobs,
    invalidJobs: acc.invalidJobs,
    examples: exampleJobs(acc.jobRows),
    samples: acc.samples,
    firstSeen: acc.firstMs === null ? null : new Date(acc.firstMs).toISOString(),
    lastSeen: acc.lastMs === null ? null : new Date(acc.lastMs).toISOString(),
  };
};

/**
 * Pure: fold one journal tail into the Devin-stop cells. Only
 * DEVIN_STOP rows inside [nowMs - windowHours, nowMs] count; other
 * event kinds, out-of-window rows and malformed bodies are skipped.
 * Bodies outside the pinned grammar accumulate into the unrecognized
 * drift cell.
 */
export function foldDevinStopEvents(text: string, nowMs: number, windowHours: number): DevinStopFold {
  const since = nowMs - windowHours * 3_600_000;
  const fold: DevinStopFold = { cells: [], malformedLines: 0 };
  const typed = new Map<string, Acc>();
  const drift = newAcc();

  for (const line of text.split('\n')) {
    const m = LINE.exec(line);
    if (m === null) {
      // A timestamped row that fails the event shape is corrupt; unrelated
      // non-event text (a partial append) is simply not evidence.
      if (/^\d{4}-\d{2}-\d{2} /.test(line)) fold.malformedLines += 1;
      continue;
    }
    const rest = m[3]!;
    // The writer's event kinds all open with an uppercase token; a
    // timestamped row that does not is corrupt journal content, the same
    // malformed accounting the sibling dispatch-events.log folds apply.
    if (!/^[A-Z]/.test(rest)) { fold.malformedLines += 1; continue; }
    const ms = eventMs(m[1]!, m[2]!);
    if (!Number.isFinite(ms)) { fold.malformedLines += 1; continue; }
    if (ms < since || ms > nowMs) continue;
    const parsed = parseRow(rest, ms);
    if (parsed === 'malformed') { fold.malformedLines += 1; continue; }
    if (parsed === null) continue;

    if (parsed.reason === null) {
      touch(drift, parsed.ms, null, parsed.body, true);
      continue;
    }

    let acc = typed.get(parsed.reason);
    if (acc === undefined) {
      acc = newAcc();
      typed.set(parsed.reason, acc);
    }
    touch(acc, parsed.ms, parsed.job, parsed.body, false);
  }

  const cells: DevinStopCell[] = [
    ...[...typed.entries()].map(([reason, acc]) => toCell(reason.slice(0, MAX_REASON_CHARS), reason, acc)),
    ...(drift.rows > 0 ? [toCell('fleet:unrecognized', null, drift)] : []),
  ].sort((a, b) => b.rows - a.rows || b.days - a.days || a.cellKey.localeCompare(b.cellKey));
  fold.cells = cells;
  return fold;
}

// ---------------------------------------------------------------------------
// Cells — recurring evidence only
// ---------------------------------------------------------------------------

/**
 * Pure: cells whose recorded stop evidence reaches the recurring bar —
 * every reason needs enough recorded episodes across enough distinct
 * UTC days (each row is a whole fleet stop, so the bar is lower than
 * the sibling per-candidate folds' but the same recurrence contract:
 * episodes on separate days, never one incident). Sorted by row count
 * descending — the most persistent patterns first — then day count,
 * then cell key.
 */
export function devinStopCells(fold: DevinStopFold): DevinStopCell[] {
  return fold.cells
    .filter((cell) => cell.rows >= DEVIN_STOP_MIN_ROWS && cell.days >= DEVIN_STOP_MIN_DAYS)
    .sort((a, b) => b.rows - a.rows || b.days - a.days || a.cellKey.localeCompare(b.cellKey));
}

// ---------------------------------------------------------------------------
// Item builders
// ---------------------------------------------------------------------------

const EVIDENCE = 'The evidence is dispatch-events.log at the root of the fleet runs directory (~/.ashlr-runs or $ASHLR_RUNS_DIR) — the runs-ROOT append-only journal contrib/mac/host-integration/devin-overage-stop.py appends to on each NEW Devin billing stop, a different stream from queue/dispatch-events.log (planner events), from metrics/jobs.jsonl (the metric() receipts), from metrics/work-market.jsonl (the market_metric route_decision/posture rows) and from queue/slots.json (current per-lane target/held state, no history — the stop writes held_by=\'devin-overage-stop\' rows there directly under dispatchd.lock and emits no SLOTS/LANE_HOLD ev line). After a Devin lane job finishes, the script\'s scan classifies the bounded job-log tail for real overage/billing/quota/plan-exhaustion/auto-recharge patterns — the _NEVER filter drops rate-limit and token-usage prose first — and on a hit apply() holds the devin and devin-flash lanes at target 0, writes queue/DEVIN_STOP once (O_EXCL, one episode per file lifetime), and logs one \'DEVIN_STOP reason=<id> job=<id>\' row. _log_reason fires only on the new-stop path: an already-stopped apply re-asserts the slot holds but appends no row, so each journal row is one distinct stop episode. The reason vocabulary is closed at the classifier\'s eight ids (devin_buy_more, devin_acu_purchase, devin_auto_recharge, devin_overage, devin_billing, devin_acu_exhausted, devin_weekly_quota, devin_plan_exhausted); the job token is the triggering job id or the literal \'invalid\' when the argv job failed the writer\'s JID shape. The classifier patterns, the _NEVER filter, the slot-hold fields, the stop file lifecycle and the _log_reason call are pinned, Security-reviewed ops machinery in contrib/mac that agents never edit live.';

const PINNED_NOTE = ' contrib/mac/host-integration/devin-overage-stop.py is pinned Security machinery: a fix there needs Security review and re-pin before install — prefer evidence-backed changes in this repository\'s src/ where the cause lives (spend pacing, seat routing, weekly-capacity tracking, model-cap calibration, the Devin lane\'s quota consumers), and document pinned-side findings for the owner rather than working around them.';

const NO_CHANGE = 'If the window has rolled forward, the pattern traced to deliberate operator state (a billing plan change, a since-landed spend or routing repair, a quota window that has since reset), this checkout is not the fleet repository the journal describes, or the cause is pinned/host-side machinery — report no-change and name the evidence.';

const boundNote = (lowerBound: boolean): string =>
  lowerBound ? ' The journal tail was truncated at the bounded read, so these counts cover only the retained window — a lower bound, not the full window.' : '';

function seenText(cell: DevinStopCell): string {
  if (cell.firstSeen === null || cell.lastSeen === null) return '';
  return cell.firstSeen === cell.lastSeen
    ? ` Recorded ${cell.firstSeen}.`
    : ` Recorded ${cell.firstSeen} through ${cell.lastSeen}.`;
}

function jobsText(cell: DevinStopCell): string {
  if (cell.reason === null || cell.jobs === 0) return '';
  const churn = cell.repeatJobs > 0
    ? ` ${cell.repeatJobs} of them recorded on two or more episodes — the repeat-offender measure.`
    : '';
  const invalid = cell.invalidJobs > 0
    ? ` ${cell.invalidJobs} episode(s) recorded the writer's 'invalid' job marker — the triggering job id failed the writer's own JID shape, so those episodes cannot be attributed.`
    : '';
  return ` ${cell.jobs} distinct triggering job(s).${churn}${invalid}`;
}

function examplesText(cell: DevinStopCell): string {
  return cell.examples.length === 0 ? '' : ` Example job ids: ${cell.examples.join(', ')}.`;
}

function samplesText(cell: DevinStopCell): string {
  return cell.samples.length === 0 ? '' : ` Recorded body sample(s): ${cell.samples.map((s) => `'${s}'`).join(', ')}.`;
}

/** The classifier's reason vocabulary and what each id means — keyed by reason. */
const REASON_TEXT: Record<string, { what: string; meaning: string; hunt: string }> = {
  devin_overage: {
    what: 'Devin plan-overage billing stops',
    meaning: 'job logs keep classifying as devin_overage — ERROR-prefixed or structured overage/usage-beyond-plan/pay-as-you-go signals — and each hit freezes the devin and devin-flash lanes at target 0 until ops clears queue/DEVIN_STOP',
    hunt: 'first check whether the fleet is genuinely over its Devin plan allowance — Devin ACU/weekly consumption journals, api-spend.jsonl Devin rows, the weekly-capacity projection and seat routing — or whether job logs carry overage-shaped text that is not billing (the classifier is pinned and its _NEVER filter already drops rate-limit prose, so a real classification means billing vocabulary survived). If spend is real, the this-repository levers are spend pacing (spend-budget, model-caps, seat routing away from metered Devin lanes, batch sizing) — if the classifier misfires on legitimate output, that is pinned-side evidence to report',
  },
  devin_billing: {
    what: 'Devin billing/payment-required stops',
    meaning: 'job logs keep classifying as devin_billing — billing_error/payment_required/HTTP 402/structured billing signals — and each hit freezes the devin and devin-flash lanes at target 0',
    hunt: 'a billing_error or payment_required classification usually means the Devin account itself is out of credit or payment is failing — check the Devin API outcome journal and weekly-capacity reads for the recorded state before treating it as fleet spend. If the account is genuinely dry, the stop is the designed guard working and the only this-repository lever is keeping Devin-laned work off metered seats until billing is restored (seat routing, lane holds) — report the account-side cause for the owner rather than patching around it',
  },
  devin_acu_exhausted: {
    what: 'Devin ACU-quota exhaustion stops',
    meaning: 'job logs keep classifying as devin_acu_exhausted — ACU limit/quota reached or ACUs exhausted/depleted — and each hit freezes the devin and devin-flash lanes at target 0',
    hunt: 'ACU exhaustion is the Devin lane\'s metered allowance running dry — cross-reference the lane\'s recorded ACU spend (jobs.jsonl finish rows\' acus fields, api-spend.jsonl, weekly-capacity remaining) against the jobs that triggered the stops: a few heavy jobs burning the window means work-sizing or lane-placement is the lever here; steady burn across the fleet means the allowance itself is undersized for the workload — a capacity/planning finding for the owner, with this-repository pacing as the interim lever',
  },
  devin_weekly_quota: {
    what: 'Devin weekly-quota exhaustion stops',
    meaning: 'job logs keep classifying as devin_weekly_quota — the agent-error weekly usage quota exhausted line — and each hit freezes the devin and devin-flash lanes at target 0',
    hunt: 'the weekly quota is Devin\'s own plan window — check when the stops cluster relative to the quota reset (the weekly-capacity projection carries reset timing) and which lanes/models consumed the window. If the fleet keeps exhausting the week early, the levers here are quota pacing across the week, shifting eligible work to subscription or local lanes earlier, and job sizing — the same spend-pacing family as the other reason cells',
  },
  devin_plan_exhausted: {
    what: 'Devin plan-usage exhaustion stops',
    meaning: 'job logs keep classifying as devin_plan_exhausted — plan usage exhausted/exceeded or included allowance exhausted — and each hit freezes the devin and devin-flash lanes at target 0',
    hunt: 'plan exhaustion overlaps devin_acu_exhausted and devin_weekly_quota but names the broader plan allowance — check the Devin weekly-capacity and consumption journals for which allowance ran dry and whether the fleet\'s Devin-laned share exceeds what the plan sustainably covers. The this-repository levers are the same pacing/routing family; a plan that cannot carry the fleet\'s Devin work is an owner-side capacity finding to document',
  },
  devin_buy_more: {
    what: 'Devin buy-more-ACUs prompts in job logs',
    meaning: 'job logs keep classifying as devin_buy_more — ERROR-prefixed or structured buy-more/purchase-more-ACUs signals — and each hit freezes the devin and devin-flash lanes at target 0',
    hunt: 'buy-more signals mean Devin itself is asking for a top-up — check whether the fleet\'s Devin spend is configured to auto-purchase (an owner/billing decision Mason owns — never touch billing) or whether jobs are hitting the plan edge repeatedly because pacing lets the window drain. This-repository levers are pacing and routing; the purchase decision itself is owner-side and must be surfaced, never acted on',
  },
  devin_acu_purchase: {
    what: 'Devin ACU-purchase signals in job logs',
    meaning: 'job logs keep classifying as devin_acu_purchase — structured ACU purchase/extra-ACUs signals — and each hit freezes the devin and devin-flash lanes at target 0',
    hunt: 'ACU-purchase classifications overlap buy-more — check the Devin API outcome journal and consumption reads for whether purchases are actually being attempted (owner/billing side) or whether the classifier is matching purchase-option text in job output. If real purchases are firing, that is an owner-side billing event to surface immediately; if the classification is a false positive on job prose, that is pinned-side classifier evidence to report',
  },
  devin_auto_recharge: {
    what: 'Devin auto-recharge signals in job logs',
    meaning: 'job logs keep classifying as devin_auto_recharge — ERROR-prefixed or structured auto-recharge/automatic-recharge signals — and each hit freezes the devin and devin-flash lanes at target 0',
    hunt: 'auto-recharge classifications mean the Devin account may be configured to purchase ACUs automatically when the plan drains — an owner-side billing setting (Mason owns payments; never touch billing). Check the Devin consumption journals for recharge-shaped spend and surface the finding for the owner; this-repository levers are only the pacing/routing that keeps the fleet off the plan edge in the first place',
  },
};

const DRIFT_TEXT = {
  what: 'unrecognized Devin-stop rows',
  meaning: 'DEVIN_STOP rows keep landing outside the writer\'s pinned \'reason=<id> job=<id>\' grammar — pinned-writer drift (a new emit shape, a reworded tail, a new field) or journal corruption the fold refuses to classify',
  hunt: 'read the recorded body samples and diff them against contrib/mac/host-integration/devin-overage-stop.py\'s _log_reason format string — a new legitimate emit shape means the pinned grammar in this feed (and any sibling reader of the journal) needs the new shape added deliberately, never guessed; corruption means the journal writer itself is suspect, which is pinned-side evidence to report',
};

function cellText(cell: DevinStopCell): { what: string; meaning: string; hunt: string } {
  if (cell.reason === null) return DRIFT_TEXT;
  return REASON_TEXT[cell.reason] ?? {
    what: `Devin-stop reason '${cell.reason}'`,
    meaning: `job logs keep classifying under the recorded reason '${cell.reason}' — a reason id outside the classifier's documented eight but inside the writer's REASON shape, so a newer classifier revision emitted it — and each hit freezes the devin and devin-flash lanes at target 0`,
    hunt: 'the reason id is recorded evidence, not a guess: find which classifier pattern emits it in contrib/mac/host-integration/devin-overage-stop.py (a newer pinned revision may carry reasons this feed\'s text predates), then apply the same billing-vs-fleet-cause split the documented reasons get — real spend pressure is a this-repository pacing/routing problem, classifier drift or account-side billing is pinned/owner-side evidence to report',
  };
}

function devinStopPrompt(cell: DevinStopCell, lowerBound: boolean): string {
  const text = cellText(cell);
  const drift = cell.reason === null
    ? ' The recorded bodies sit outside the writer\'s pinned grammar — pinned-writer drift or journal corruption, never silently classified.'
    : '';
  return [
    `Phantom's fleet keeps recording Devin billing hard-stops — ${cell.rows} recorded episode(s) spanning ${cell.days} UTC day(s) inside the window, each one freezing the devin and devin-flash lanes at target 0 — the self-improvement work this backlog exists for.`,
    '',
    `Each row is one distinct stop episode: ${text.meaning}.${drift}${seenText(cell)}${jobsText(cell)}${examplesText(cell)}${samplesText(cell)}${boundNote(lowerBound)}`,
    '',
    EVIDENCE,
    '',
    `Find which side owns the recurring ${text.what} before changing anything: ${text.hunt}. Fix what lives here — spend pacing, seat routing, quota tracking or lane placement in this repository's src/. ${PINNED_NOTE}`,
    '',
    `If the window has rolled forward, the pattern traced to deliberate operator state, this checkout is not the fleet repository the journal describes, or the cause is pinned/host-side machinery — report no-change and name the evidence. ${NO_CHANGE}`,
  ].join('\n');
}

const REASON_TITLE: Record<string, string> = {
  devin_overage: 'Devin plan-overage stops keep freezing the Devin lanes',
  devin_billing: 'Devin billing/payment-required stops keep freezing the Devin lanes',
  devin_acu_exhausted: 'Devin ACU-quota exhaustion keeps freezing the Devin lanes',
  devin_weekly_quota: 'Devin weekly-quota exhaustion keeps freezing the Devin lanes',
  devin_plan_exhausted: 'Devin plan-usage exhaustion keeps freezing the Devin lanes',
  devin_buy_more: 'Devin buy-more-ACUs prompts keep freezing the Devin lanes',
  devin_acu_purchase: 'Devin ACU-purchase signals keep freezing the Devin lanes',
  devin_auto_recharge: 'Devin auto-recharge signals keep freezing the Devin lanes',
};

function devinStopItem(cell: DevinStopCell, repo: string, truncated: boolean): CloudBacklogItem {
  const title = (cell.reason === null
    ? 'Unrecognized Devin-stop rows keep landing in the dispatch journal'
    : (REASON_TITLE[cell.reason] ?? `Devin-stop reason '${cell.reason}' keeps freezing the Devin lanes`)
  ).slice(0, MAX_TITLE_CHARS);
  return {
    id: `fleet-devin-stop-${sha(`devin-stop:${cell.cellKey}`)}`,
    title,
    prompt: devinStopPrompt(cell, truncated),
    area: 'devin-stop',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for the dispatch-events journal's recurring Devin-stop
 * cells. Total: any read or fold failure yields no items rather than
 * throwing into discovery.
 */
export async function devinStopBacklogItems(opts: DevinStopItemsOptions): Promise<CloudBacklogItem[]> {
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
    const windowHours = opts.windowHours ?? DEVIN_STOP_WINDOW_HOURS;
    const path = opts.journalPath ?? join(runsDir, DEVIN_STOP_EVENTS_RELATIVE);
    const tail = await readLedgerTail(path, DEVIN_STOP_TAIL_BYTES);
    if (tail.state !== 'read') return [];
    const fold = foldDevinStopEvents(tail.text, nowMs, windowHours);
    const cells = devinStopCells(fold);
    if (cells.length === 0) return [];
    const limit = Math.max(1, Math.min(opts.limit ?? DEVIN_STOP_MAX_ITEMS, DEVIN_STOP_ITEM_HARD_MAX));
    return cells.slice(0, limit).map((cell) => devinStopItem(cell, repo, tail.truncated));
  } catch {
    return [];
  }
}
