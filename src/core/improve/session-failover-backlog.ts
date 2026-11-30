/**
 * Session-failover advisory journals → self-improvement backlog items.
 *
 * dispatchd's session-handoff advisory (handoff_advice in
 * contrib/mac/session_handoff.py — advisory only, it never reads packet
 * bodies, changes routes, signals workers or launches) is appended at
 * two points in contrib/mac/dispatchd.py, each under the writer's own
 * `session-failover.v1` / `session_handoff_advisory` row contract
 * ({job, lane, trigger, target, packet:'handffs/<job>.jsonl',
 * next:'validate-packet-repo-capabilities-and-claim', dispatched:false}):
 *
 *   - trigger 'rate-limit': the usage-limit wall scan (ab_scan, around
 *     dispatchd.py:611) matched a finished job's log tail, ab_run()
 *     proved the run produced no work, and one advisory row lands in
 *     metrics/jobs.jsonl through metric() — stamped with metric()'s
 *     ISO `ts`, once per job because the .autobackoff.seen marker caps
 *     the scan. target is always null: the packet itself validates
 *     repo, capabilities and claims on resume.
 *   - trigger 'quota-exhausted': every market tick re-checks each
 *     waiting job's standing lane (dispatchd.py:2461); when that lane's
 *     view quota reads 0, one advisory row lands in
 *     metrics/work-market.jsonl through market_metric() — stamped with
 *     market_metric()'s epoch-seconds `ts`, re-recorded every tick the
 *     job keeps waiting, with target set to the market's chosen_lane
 *     for that tick.
 *
 * Until now the only consumers were router-side weight evidence:
 * foldMarketHandoffAdvisories and the jobs-ledger advisory fold in
 * src/core/router/outcomes.ts (HANDOFF_EVENT, shared handoffAdvisory
 * contract) feed router.outcome.v1 rows that weight-proposals.ts turns
 * into lane/model weight proposals — a tuning input, never work. The
 * sibling backlog feeds own the surrounding evidence but not these
 * rows: unfed-backlog folds route_decision and unfed_capacity (the
 * market's per-tick rejections and headroom), backoff-skip-backlog
 * folds the autobackoff_skip/authbackoff_skip helper-failure receipts,
 * friction folds the autobackoff_hold/authbackoff_hold lane holds, and
 * session-handoff-backlog folds the <runs>/handoffs/<job>.jsonl
 * checkpoint journals the advisories point at — none of them reads a
 * session_handoff_advisory row. So a lane whose sessions kept dying on
 * usage-limit walls before producing work, or a lane that stayed at
 * zero measured quota while producers kept hinting jobs at it, was
 * recorded evidence that never became scheduled self-improvement work.
 *
 * sessionFailoverBacklogItems carries both journals' advisory rows into
 * discoverBacklog, so `phm improve discover` and the scheduler's
 * autoDiscover queue recurring failover pressure exactly like the
 * sibling fleet-evidence sources beside it.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. Each journal is read once through readLedgerTail's
 *    bounded no-follow tail (metrics/jobs.jsonl and
 *    metrics/work-market.jsonl under the runs dir — $ASHLR_RUNS_DIR
 *    when absolute, else ~/.ashlr-runs); nothing is written and no
 *    network is touched. A missing or unreadable journal yields no
 *    items; malformed lines, other schemas, other events and
 *    out-of-window or future-stamped rows are skipped, never guessed.
 *  - Rows count only under the writer's contract, mirrored from the
 *    producer (contrib/mac/session_handoff.py handoff_advice) and the
 *    router's own fold (src/core/router/outcomes.ts handoffAdvisory):
 *    schema 'session-failover.v1', event name 'session_handoff_advisory'
 *    under the ledger's event/type/kind aliases, trigger in the closed
 *    {rate-limit, quota-exhausted} vocabulary, and job/lane/target in
 *    the producer's own label shape. A malformed lane drops the row —
 *    the producer never writes one — while a malformed or absent
 *    target records null, never a guessed lane. Timestamps follow each
 *    journal's own dialect: jobs.jsonl rows through ledgerEventTs (the
 *    ISO stamps metric() writes), work-market.jsonl rows through the
 *    epoch-seconds `ts` market_metric() writes.
 *  - Recurring means recorded across jobs and days: a cell emits only
 *    at SESSION_FAILOVER_MIN_JOBS distinct recorded job ids across
 *    SESSION_FAILOVER_MIN_DAYS distinct UTC days inside the window —
 *    the same bars the sibling market-decision cells apply. The
 *    quota-exhausted trigger re-records every waiting job each tick,
 *    so rows collapse to distinct jobs and days rather than inflating
 *    on the per-tick re-evaluation; the recorded row count and the
 *    market's chosen targets are still quoted as recorded evidence.
 *  - Only the fleet's own repository inherits the items: the journals
 *    carry no per-job repository dimension, so items emit only when
 *    the backlog target's repository name is 'phantom' — the same
 *    last-segment rule the sibling fleet-evidence sources apply.
 *  - Truncation is stated, never hidden: when either bounded tail cuts
 *    older rows, every prompt says the counts are a lower bound.
 *  - Dedup is downstream. The item id hashes the cell identity (the
 *    trigger and lane — never the counts or timestamps), so a refresh
 *    re-derives the same id and appendUserBacklogItems adds only what
 *    is new; a quiet window stops re-adding.
 *  - Every emitted prompt keeps the evidence framing: counts are
 *    quoted only as recorded, example job ids are producer-shape
 *    validated, and the brief carries the usual no-change escape.
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { ledgerEventTs } from '../fleet/jobs-ledger-dialect.js';
import { readLedgerTail, ROUTER_MARKET_LEDGER_RELATIVE } from '../router/outcomes.js';
import { scrubSecrets } from '../util/scrub.js';

/** Items one call may emit; trigger × lane cells stay well under this on a real fleet. */
export const SESSION_FAILOVER_MAX_ITEMS = 12;
const SESSION_FAILOVER_ITEM_HARD_MAX = 25;
/** Evidence window: the sibling fleet-evidence convention. */
export const SESSION_FAILOVER_WINDOW_HOURS = 168;
/**
 * Bounded tail of each append-only journal. jobs.jsonl and
 * work-market.jsonl are the fleet's two busiest ledgers; the sibling
 * feeds read the same 32 MiB tails, and prompts state any truncation
 * as a lower bound.
 */
const SESSION_FAILOVER_TAIL_BYTES = 32 * 1024 * 1024;
/** A cell emits only at this many distinct recorded job ids... */
export const SESSION_FAILOVER_MIN_JOBS = 3;
/** ...across at least this many distinct UTC days — the sibling recurring-failures bar. */
export const SESSION_FAILOVER_MIN_DAYS = 2;
/** The fleet's own repository label: failover evidence is this install's machinery, never another target's. */
const FLEET_REPO_NAME = 'phantom';
/** The producer's own label shape (session_handoff.py handoff_advice): job, lane and target all match it or no row exists. */
const LABEL = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/;
/** The producer's closed trigger vocabulary. */
const TRIGGERS: ReadonlySet<string> = new Set(['rate-limit', 'quota-exhausted']);
/** Ledger event-name aliases, the same set the router's advisory fold accepts. */
const EVENT_NAME_KEYS = ['event', 'type', 'kind'] as const;
/** Distinct job ids tracked per cell before the sample saturates (quoted counts become a lower bound). */
const MAX_TRACKED_JOBS = 256;
/** Market chosen-lane targets tracked per cell (the failover pressure direction). */
const MAX_TARGETS = 32;
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** Ledger-recorded strings are unbounded text; flatten, scrub and cap before display. */
const MAX_NAME_CHARS = 60;
/** Example job ids and target lanes quoted inside one prompt. */
const MAX_EXAMPLES = 3;
/** Distinct UTC days quoted inside one prompt before the rest is summarized. */
const MAX_PROMPT_DAYS = 4;

export interface SessionFailoverItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Runs dir holding metrics/jobs.jsonl and metrics/work-market.jsonl; $ASHLR_RUNS_DIR wins when set. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Evidence window in hours (default SESSION_FAILOVER_WINDOW_HOURS). */
  windowHours?: number;
  /** Most items one call emits (default SESSION_FAILOVER_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Clock anchoring the window (default: now). */
  now?: Date;
}

/** Which journal a validated advisory row came from — the two writer paths stamp different timestamp dialects. */
export type SessionFailoverSource = 'jobs' | 'market';

/** One validated session-failover.v1 advisory row. */
export interface SessionFailoverRecord {
  atMs: number;
  source: SessionFailoverSource;
  trigger: 'rate-limit' | 'quota-exhausted';
  job: string;
  lane: string;
  /** The market's chosen lane for quota-exhausted rows; null for rate-limit and malformed values. */
  target: string | null;
}

/** One recurring (trigger, lane) cell: the recorded rows, the distinct jobs and days they span, and the quoted detail. */
export interface SessionFailoverCell {
  trigger: 'rate-limit' | 'quota-exhausted';
  lane: string;
  /** Advisory rows recorded inside the window (the quota-exhausted trigger re-records per tick). */
  rows: number;
  /** Distinct recorded job ids — a lower bound when jobsCapped is set. */
  jobs: number;
  jobsCapped: boolean;
  /** Up to MAX_EXAMPLES job ids the journal recorded, first-seen order. */
  examples: string[];
  /** Distinct UTC days the rows fall on. */
  days: number;
  /** Sorted UTC day strings the rows fall on. */
  dayList: string[];
  /** Recorded market chosen-lane targets, most frequent first (quota-exhausted rows only). */
  targets: [string, number][];
  /** The journals the cell's rows came from, sorted. */
  sources: string[];
  /** ISO bounds of the recorded rows; null when none carried a usable timestamp. */
  firstSeen: string | null;
  lastSeen: string | null;
  /** True when either journal's bounded tail cut older rows: counts are a lower bound. */
  lowerBound: boolean;
}

/** The repository name both vocabularies record: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

/** Ledger-recorded strings are regex-bounded already; scrub and cap defensively before display. */
function fieldText(value: string, max: number): string {
  return scrubSecrets(value).replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, max);
}

const sha = (value: string): string => createHash('sha256').update(value).digest('hex').slice(0, 16);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const labelField = (value: unknown): string | null =>
  typeof value === 'string' && LABEL.test(value) ? value : null;

const SOURCE_JOURNAL: Record<SessionFailoverSource, string> = {
  jobs: 'metrics/jobs.jsonl',
  market: 'metrics/work-market.jsonl',
};

/**
 * Pure: validate one journal line as a session-failover.v1 advisory row
 * under the producer contract. Returns null for foreign schemas, other
 * events, out-of-vocabulary triggers, malformed job/lane labels, an
 * unusable timestamp for the journal's own dialect, and non-object or
 * unparseable lines — every skip is honest absence, never a guess.
 */
export function parseSessionFailoverLine(
  line: string,
  source: SessionFailoverSource,
  cutoffMs: number,
  nowMs: number,
): SessionFailoverRecord | null {
  const trimmed = line.trim();
  if (trimmed === '') return null;
  // Cheap prefilter before the parse: the advisory value string appears
  // under whichever event-alias key the row carries.
  if (!trimmed.includes('"session_handoff_advisory"')) return null;
  let row: unknown;
  try { row = JSON.parse(trimmed); } catch { return null; }
  if (!isRecord(row) || row['schema'] !== 'session-failover.v1') return null;
  const event = EVENT_NAME_KEYS.map((key) => row[key]).find((v) => typeof v === 'string');
  if (typeof event !== 'string' || event.toLowerCase() !== 'session_handoff_advisory') return null;
  const trigger = row['trigger'];
  if (typeof trigger !== 'string' || !TRIGGERS.has(trigger)) return null;
  const job = labelField(row['job']);
  const lane = labelField(row['lane']);
  // The producer never writes a row without a valid job and lane
  // (handoff_advice returns None otherwise), so a malformed one is
  // foreign or corrupt evidence — skipped, never folded under a guess.
  if (job === null || lane === null) return null;
  // Timestamps follow each journal's own writer dialect: metric()
  // stamps jobs.jsonl rows with an ISO `ts` (ledgerEventTs reads the
  // ledger's timestamp aliases), market_metric() stamps work-market
  // rows with epoch-seconds `ts`.
  const atMs = source === 'jobs'
    ? ledgerEventTs(row, null)
    : (typeof row['ts'] === 'number' && Number.isFinite(row['ts']) ? row['ts'] * 1000 : null);
  if (atMs === null || atMs < cutoffMs || atMs > nowMs) return null;
  return {
    atMs,
    source,
    trigger: trigger as 'rate-limit' | 'quota-exhausted',
    job,
    lane,
    target: labelField(row['target']),
  };
}

/**
 * Pure: parse one journal tail into validated advisory records. Only
 * rows whose own fields validate count; foreign lines, other events and
 * out-of-window stamps are all skipped.
 */
export function parseSessionFailoverRows(
  text: string,
  source: SessionFailoverSource,
  cutoffMs: number,
  nowMs: number,
): SessionFailoverRecord[] {
  const out: SessionFailoverRecord[] = [];
  for (const line of text.split(/\r?\n/)) {
    const record = parseSessionFailoverLine(line, source, cutoffMs, nowMs);
    if (record !== null) out.push(record);
  }
  return out;
}

/**
 * Pure: fold validated advisory records into per-(trigger, lane) cells.
 * Rows count individually — the quota-exhausted trigger legitimately
 * re-records a waiting job every tick — while recurrence is measured
 * on distinct jobs and UTC days so per-tick re-evaluation cannot mint
 * a pattern by itself. Every cell returns; emitWorthy applies the
 * recurring bars.
 */
export function foldSessionFailoverCells(
  records: readonly SessionFailoverRecord[],
  lowerBound = false,
): SessionFailoverCell[] {
  interface Acc {
    trigger: 'rate-limit' | 'quota-exhausted';
    lane: string;
    rows: number;
    jobs: Set<string>;
    jobsCapped: boolean;
    examples: string[];
    days: Set<string>;
    targets: Map<string, number>;
    targetsCapped: boolean;
    sources: Set<SessionFailoverSource>;
    firstMs: number;
    lastMs: number;
  }
  const cells = new Map<string, Acc>();
  for (const record of records) {
    const key = `${record.trigger}:${record.lane}`;
    let cell = cells.get(key);
    if (cell === undefined) {
      cell = {
        trigger: record.trigger, lane: record.lane, rows: 0,
        jobs: new Set(), jobsCapped: false, examples: [],
        days: new Set(), targets: new Map(), targetsCapped: false,
        sources: new Set(), firstMs: record.atMs, lastMs: record.atMs,
      };
      cells.set(key, cell);
    }
    cell.rows += 1;
    if (!cell.jobs.has(record.job)) {
      if (cell.jobs.size >= MAX_TRACKED_JOBS) cell.jobsCapped = true;
      else {
        cell.jobs.add(record.job);
        if (cell.examples.length < MAX_EXAMPLES) cell.examples.push(record.job);
      }
    }
    cell.days.add(new Date(record.atMs).toISOString().slice(0, 10));
    if (record.target !== null) {
      if (!cell.targets.has(record.target)) {
        if (cell.targets.size >= MAX_TARGETS) cell.targetsCapped = true;
        else cell.targets.set(record.target, 0);
      }
      const target = cell.targets.get(record.target);
      if (target !== undefined) cell.targets.set(record.target, target + 1);
    }
    cell.sources.add(record.source);
    cell.firstMs = Math.min(cell.firstMs, record.atMs);
    cell.lastMs = Math.max(cell.lastMs, record.atMs);
  }
  return [...cells.values()]
    .map((cell) => ({
      trigger: cell.trigger,
      lane: cell.lane,
      rows: cell.rows,
      jobs: cell.jobs.size,
      jobsCapped: cell.jobsCapped,
      examples: cell.examples.slice(0, MAX_EXAMPLES),
      days: cell.days.size,
      dayList: [...cell.days].sort(),
      targets: [...cell.targets.entries()]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .slice(0, MAX_EXAMPLES),
      sources: [...cell.sources].map((s) => SOURCE_JOURNAL[s]).sort(),
      firstSeen: new Date(cell.firstMs).toISOString(),
      lastSeen: new Date(cell.lastMs).toISOString(),
      lowerBound,
    }))
    .sort((a, b) => b.jobs - a.jobs || b.rows - a.rows ||
      a.trigger.localeCompare(b.trigger) || a.lane.localeCompare(b.lane));
}

/**
 * The recurring-evidence bar every cell must clear: enough distinct
 * recorded jobs across enough distinct UTC days — one dead session or
 * one busy day is an incident, not a pattern.
 */
function emitWorthy(cell: SessionFailoverCell): boolean {
  return cell.jobs >= SESSION_FAILOVER_MIN_JOBS && cell.days >= SESSION_FAILOVER_MIN_DAYS;
}

const NO_CHANGE = 'If the window has rolled forward, the quota window reset or the wall cleared, the condition was a one-off burst the fleet absorbed, the recorded lanes were deliberately held or drained by an operator, the zero-quota readings trace to owner-side state (credentials, billing, provider-side exhaustion) or pinned ops machinery (contrib/mac dispatchd.py, work_market.py and session_handoff.py — Security-reviewed and re-pinned, never edited live), or this checkout is not the fleet repository the journals describe — report no-change and name the evidence.';

/** The evidence pointers every prompt shares; both journals' writer contracts are named so the session can reproduce the fold. */
const EVIDENCE = 'The evidence is two append-only journals under the fleet runs directory (~/.ashlr-runs or $ASHLR_RUNS_DIR): metrics/jobs.jsonl — dispatchd\'s metric() appends the rate-limit session_handoff_advisory verdict once per job after the usage-limit scan proves a run produced no work — and metrics/work-market.jsonl — market_metric() appends the quota-exhausted verdict every tick a waiting job\'s standing lane measures zero quota, with target set to the market\'s chosen lane. Both rows carry schema \'session-failover.v1\', event \'session_handoff_advisory\', job, lane, trigger and target, written by handoff_advice in contrib/mac/session_handoff.py (advisory only: it never reads packet bodies, changes routes, signals workers or launches) and driven from contrib/mac/dispatchd.py. src/core/router/outcomes.ts folds the same rows (HANDOFF_EVENT, the shared handoffAdvisory contract) into router.outcome.v1 evidence that weight-proposals.ts turns into lane/model weight proposals — a tuning input that never queued work; src/core/improve/session-handoff-backlog.ts folds the handoffs/<job>.jsonl checkpoint journals the advisories point at, a different file.';

/** What this repository owns on the failover path, stated once for every trigger. */
const OWNERSHIP = 'What this repository owns is everything upstream of the advisory: the queue spec producers that mint preferred_lane hints (queue/ready.tsv rows, router-queue.md envelopes, the restock templates), the lane advertisement and quota-evidence readers in src/core/fleet and src/core/queue (slots.json, models.json, budget-overrides.json, the usage-readings and capacity folds), and the lane-target audit trail in queue/lane-target-changes.log. What it does not own is the pinned dispatcher copy — contrib/mac/dispatchd.py, work_market.py and session_handoff.py install to ~/.ashlr-runs/bin only through Security review and re-pin — nor the providers\' quota windows themselves.';

const TRIGGER_GLOSS: Record<'rate-limit' | 'quota-exhausted', string> = {
  'rate-limit': 'each row is one finished run attempt on the named lane whose log tail matched a provider usage-limit wall and whose work check proved no work was produced — dispatchd wrote the advisory once per job and pointed at handoffs/<job>.jsonl for the resume packet',
  'quota-exhausted': 'each row is one market tick\'s re-check of a waiting job whose standing lane hint measured zero quota — the same job re-records every tick it keeps waiting, and target names the lane the market chose instead',
};

const TRIGGER_LEAD: Record<'rate-limit' | 'quota-exhausted', (cell: SessionFailoverCell) => string> = {
  'rate-limit': (cell) => `Phantom's dispatcher keeps recording rate-limit session-failover advisories on lane '${cell.lane}' — ${cell.jobs} distinct job(s) across ${cell.days} UTC day(s) whose runs died on usage-limit walls before producing work, the self-improvement work this backlog exists for.`,
  'quota-exhausted': (cell) => `Phantom's work market keeps measuring zero quota on lane '${cell.lane}' under standing job hints — ${cell.jobs} distinct job(s) across ${cell.days} UTC day(s), the self-improvement work this backlog exists for.`,
};

const TRIGGER_INVESTIGATE: Record<'rate-limit' | 'quota-exhausted', string> = {
  'rate-limit': 'A rate-limit advisory means the lane\'s sessions are dying on provider usage-limit walls with no work to show — the lane is spending launches it cannot finish. Check whether the lane\'s quota posture is genuinely exhausted (the usage-readings journal, budget-overrides.json, the lane\'s posture reasons in work-market.jsonl), whether the job shapes routed there are too big for the remaining window (tier, scope and prompt size vs. what the lane typically completes), and whether lane targets or shares in slots.json and lane-target-changes.log keep feeding it work it cannot finish. The recorded example jobs\' finish rows in metrics/jobs.jsonl show what the wall looked like; the router weight fold already consumes these advisories, so check whether the weight proposals moved and the pressure persists anyway.',
  'quota-exhausted': 'A quota-exhausted advisory fires when a waiting job\'s standing lane reads quota 0 — recurrence means either producers keep minting hints at a lane whose quota is genuinely spent (find which producer writes the preferred_lane — ready.tsv specs, router-queue.md envelopes, restock templates — and whether the hint vocabulary or lane set drifted) or the zero reading is stale evidence (the quota probe failing closed, a reset the readings never recorded, a lane whose allowance evidence lives outside what the market reads). The recorded targets show where the market kept routing instead — a target that keeps absorbing the same jobs may itself be saturating. Join queue/usage-readings.log, queue/budget-overrides.json and the lane-target audit trail before changing anything.',
};

function seenText(cell: SessionFailoverCell): string {
  if (cell.firstSeen === null || cell.lastSeen === null) return '';
  return cell.firstSeen === cell.lastSeen
    ? ` Recorded ${cell.firstSeen}.`
    : ` Recorded ${cell.firstSeen} through ${cell.lastSeen}.`;
}

function boundText(cell: SessionFailoverCell): string {
  return cell.lowerBound ? ' A journal tail was truncated at the bounded read, so these counts are a lower bound.' : '';
}

function jobsText(cell: SessionFailoverCell): string {
  const count = `${cell.jobs}${cell.jobsCapped ? '+' : ''}`;
  return cell.examples.length === 0 ? '' : ` Example job ids: ${cell.examples.map((j) => fieldText(j, MAX_NAME_CHARS)).join(', ')} (${count} distinct recorded).`;
}

function daysText(cell: SessionFailoverCell): string {
  const shown = cell.dayList.slice(0, MAX_PROMPT_DAYS).join(', ');
  return cell.dayList.length > MAX_PROMPT_DAYS ? `${shown} (+${cell.dayList.length - MAX_PROMPT_DAYS} more)` : shown;
}

function targetsText(cell: SessionFailoverCell): string {
  if (cell.targets.length === 0) return '';
  return ` The market kept choosing: ${cell.targets.map(([lane, n]) => `'${fieldText(lane, MAX_NAME_CHARS)}' ×${n}`).join(', ')}.`;
}

function sourcesText(cell: SessionFailoverCell): string {
  return cell.sources.length === 0 ? '' : ` Recorded in ${cell.sources.join(' and ')}.`;
}

function failoverPrompt(cell: SessionFailoverCell): string {
  return [
    TRIGGER_LEAD[cell.trigger](cell),
    '',
    `${cell.rows} advisory row(s) recorded across ${cell.days} UTC day(s) (${daysText(cell)}).${jobsText(cell)}${targetsText(cell)}${sourcesText(cell)}${seenText(cell)}${boundText(cell)}`,
    '',
    `What the row means: ${TRIGGER_GLOSS[cell.trigger]}.`,
    '',
    EVIDENCE,
    '',
    `${OWNERSHIP} ${TRIGGER_INVESTIGATE[cell.trigger]}`,
    '',
    `Fix what lives here — the hint producers, the advertisement and quota-evidence readers, or the lane-target inputs this repository owns — rather than the pinned dispatcher copy.${NO_CHANGE}`,
  ].join('\n');
}

function failoverItem(cell: SessionFailoverCell, repo: string): CloudBacklogItem {
  const identity = `failover:${cell.trigger}:${cell.lane}`;
  return {
    id: `fleet-session-failover-${sha(identity)}`,
    title: `Session failover keeps firing on ${cell.lane}: ${cell.trigger}`.slice(0, MAX_TITLE_CHARS),
    prompt: failoverPrompt(cell),
    area: 'session-failover',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for the session-failover advisory journals' recurring
 * (trigger, lane) cells. Total: any read or fold failure yields no
 * items rather than throwing into discovery.
 */
export async function sessionFailoverBacklogItems(opts: SessionFailoverItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const home = opts.homeDir ?? homedir();
    // Same precedence the sibling fleet-evidence feeds apply: explicit
    // dir, then a non-empty ASHLR_RUNS_DIR, then ~/.ashlr-runs — an
    // empty env value is no dir at all, never the process cwd.
    const envRuns = process.env['ASHLR_RUNS_DIR']?.trim();
    const runsDir = opts.runsDir
      ?? (envRuns !== undefined && envRuns !== '' ? envRuns : join(home, '.ashlr-runs'));
    const nowMs = (opts.now ?? new Date()).getTime();
    const cutoffMs = nowMs - (opts.windowHours ?? SESSION_FAILOVER_WINDOW_HOURS) * 3_600_000;
    const [jobsTail, marketTail] = await Promise.all([
      readLedgerTail(join(runsDir, 'metrics', 'jobs.jsonl'), SESSION_FAILOVER_TAIL_BYTES),
      readLedgerTail(join(runsDir, ROUTER_MARKET_LEDGER_RELATIVE), SESSION_FAILOVER_TAIL_BYTES),
    ]);
    const records: SessionFailoverRecord[] = [];
    let truncated = false;
    if (jobsTail.state === 'read') {
      records.push(...parseSessionFailoverRows(jobsTail.text, 'jobs', cutoffMs, nowMs));
      truncated = truncated || jobsTail.truncated;
    }
    if (marketTail.state === 'read') {
      records.push(...parseSessionFailoverRows(marketTail.text, 'market', cutoffMs, nowMs));
      truncated = truncated || marketTail.truncated;
    }
    if (records.length === 0) return [];
    const cells = foldSessionFailoverCells(records, truncated).filter(emitWorthy);
    const limit = Math.max(1, Math.min(opts.limit ?? SESSION_FAILOVER_MAX_ITEMS, SESSION_FAILOVER_ITEM_HARD_MAX));
    return cells.slice(0, limit).map((cell) => failoverItem(cell, repo));
  } catch {
    return [];
  }
}
