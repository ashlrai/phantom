/**
 * restock.py merge-rate recovery journal + queue/mergerate-observed.json
 * → self-improvement backlog items.
 *
 * Phantom-repo jobs can sit in ready.tsv as PARKED-MERGERATE rows while
 * the fleet's open-PR count sits at the recovery ceiling: restock.py's
 * rate_candidates pass (contrib/mac/restock.py, the merge-rate recovery
 * block inside ready.lock) unparks them FIFO by first-observed parking
 * time, bounded each mutating run by
 *
 *   budget = max(0, 150 - count - reserved - len(reservations))
 *
 * where count is the dispatcher's phantom-open-prs "<epoch> <n>" cache
 * (fresh under ten minutes or the gate fails closed and rows stay
 * parked), reserved is a legacy aggregate tally that only drains as the
 * count rises, and reservations are per-job capacity holds so repeated
 * ticks cannot spend the same recovery budget twice. At saturation the
 * writer allows one hourly probe through the mergerate-recovery-at
 * cooldown. Each released job journals one runs-root dispatch-events.log
 * row through ev():
 *
 *   UNPARK <job> reason=MERGERATE observed_wait_seconds=<n>
 *
 * — observed_wait_seconds is time since the job's first OBSERVED parked
 * pass, a lower bound on its real wait — and the gate's persistent
 * memory is queue/mergerate-observed.json, rewritten atomically inside
 * the same ready.lock block on every mutating run that reaches it:
 *
 *   {"first": {job: epoch_seconds},        // first-observed-parked per tracked job
 *    "reservations": {job: epoch_seconds}, // in-flight recovery capacity holds
 *    "reserved": <int>,                    // legacy aggregate tally (drains only)
 *    "count": <int>}                       // last FRESH open-PR count; persists stale
 *
 * Until now neither surface had a reader. parked-dep-backlog.ts parses
 * the same UNPARK reason=MERGERATE rows but folds them as a context
 * tally only — its dead-dep and churn cells are the PARKED-DEP class's
 * alone — `phm fleet parked --json` and the ops queue view are
 * point-in-time projections with no wait history, and the state file
 * had no reader anywhere in src/. So the fleet's merge-capacity
 * starvation — the constraint the whole improvement loop merges through
 * — never became work: jobs could wait days for recovery capacity while
 * every surface showed only the current parked set.
 *
 * mergerateParkBacklogItems carries both halves into discoverBacklog:
 *
 *  - 'stall' cell: the journal side. In-window UNPARK reason=MERGERATE
 *    rows whose recorded observed_wait_seconds reach the wait bar
 *    (MERGERATE_WAIT_BAR_SECONDS — beyond the writer's hourly probe
 *    cadence, so multi-hour waits mean sustained saturation rather than
 *    one missed probe) across MERGERATE_STALL_MIN_ROWS rows and
 *    MERGERATE_STALL_MIN_DAYS distinct UTC days. Release-side evidence
 *    proves the gate is running and still cannot keep up.
 *  - 'parked' cell: the state side. queue/mergerate-observed.json's
 *    first map is the writer's own persisted per-job first-observed
 *    epochs — durable evidence independent of the journal tail. Jobs
 *    whose recorded wait reaches MERGERATE_STILL_WAIT_BAR_SECONDS
 *    (a full day) are named oldest-first; the cell is snapshot evidence
 *    and says so — the file carries no per-field timestamps and a stale
 *    file means restock has not mutated the queue, so the prompt sends
 *    the session to `phm fleet parked --json` for the live set.
 *  - 'corrupt' cell: the file exists but fails to read or parse —
 *    restock.py's own json.loads failure path resets observed={} every
 *    pass, silently dropping first-observation waits AND every capacity
 *    reservation (the double-spend protection the reservations exist
 *    for), so a persistently corrupt state file is evidence-integrity
 *    work, not just missing data. A missing file is absence, not
 *    corruption — the gate simply has not recorded a mutating run yet.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. The journal goes through readLedgerTail's bounded
 *    no-follow tail and the state file through readSource's bounded
 *    whole-file read; nothing is written and no network is touched.
 *  - Waits are lower bounds. observed_wait_seconds and the first map
 *    both measure from first OBSERVED parked — a job parked before its
 *    first tracked pass waited longer than recorded. Every prompt says
 *    so.
 *  - count is context, never a claim. The writer refreshes it only on
 *    a fresh phantom-open-prs read and the file carries no per-field
 *    timestamp, so its age is unknown — prompts quote it as the last
 *    recorded count, never as the current open-PR total.
 *  - Missing evidence yields no cells for the affected side: an
 *    unreadable journal means no stall claims; a missing state file
 *    means no parked or corrupt claims.
 *  - Fleet machinery only: both files describe this install's dispatch
 *    machinery and the recovery class tracks phantom-repo rows alone,
 *    so items emit only when the backlog target's repository name is
 *    'phantom' — the same last-segment rule the sibling feeds apply.
 *  - Dedup is downstream. Item ids hash the cell kind + repository and
 *    never the counts or timestamps, so a refresh re-derives the same
 *    id while the condition holds.
 */
import { createHash } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { readSource } from '../fleet/runs-parked-queue.js';
import { readLedgerTail } from '../router/outcomes.js';
import {
  PARKED_DEP_FUTURE_SKEW_MS,
  PARKED_DEP_TAIL_BYTES,
  PARKED_DEP_WINDOW_HOURS,
  parseParkedDepJournal,
  type ParkedDepRow,
} from './parked-dep-backlog.js';

/** Items one call may emit; the cell set is three aggregates. */
export const MERGERATE_PARK_MAX_ITEMS = 8;
const MERGERATE_PARK_ITEM_HARD_MAX = 25;
/**
 * Release-side wait bar: the writer's saturation fallback is one hourly
 * probe, so a recorded wait past four hours means the gate ran several
 * probe cycles and still could not free the job — sustained saturation,
 * not pacing.
 */
export const MERGERATE_WAIT_BAR_SECONDS = 4 * 3_600;
/** Adverse unpark rows one stall cell needs inside the window… */
export const MERGERATE_STALL_MIN_ROWS = 3;
/** …spread across at least this many distinct UTC days. */
export const MERGERATE_STALL_MIN_DAYS = 2;
/**
 * Snapshot-side wait bar: a full day parked is unambiguous starvation
 * regardless of the journal window — the first map's persisted epoch
 * is itself the multi-day evidence.
 */
export const MERGERATE_STILL_WAIT_BAR_SECONDS = 24 * 3_600;
/** The state file's bounded whole-file read — sibling state feeds' 1 MiB. */
export const MERGERATE_STATE_MAX_BYTES = 1024 * 1024;
/** The state file's path inside the fleet runs dir (restock.py Q + "/mergerate-observed.json"). */
export const MERGERATE_STATE_RELATIVE = join('queue', 'mergerate-observed.json');
/** The journal's path at the runs root (restock.py ev() appends it). */
export const MERGERATE_EVENTS_RELATIVE = 'dispatch-events.log';
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** Distinct job ids quoted inside one prompt before the remainder is summarized. */
const PROMPT_JOBS_MAX = 5;
/** The repository name the fleet machinery records: the last path segment, lowercased. */
const FLEET_REPO_NAME = 'phantom';
const fleetRepoName = (repo: string): string =>
  (repo.split('/').pop() ?? repo).trim().toLowerCase();
/**
 * State-map key shape: the writer's own job-id validation for both maps
 * ([A-Za-z0-9._-]+ fullmatch in restock.py) tightened to a bounded
 * leading-alnum token — entries outside it are dropped, never trusted.
 */
const STATE_JOB_KEY = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

// ---------------------------------------------------------------------------
// State file — queue/mergerate-observed.json
// ---------------------------------------------------------------------------

/** The writer's persisted recovery state, shape-validated for the fold. */
export interface MergerateObservedState {
  /** job → first-observed-parked epoch ms (the writer's `first` map). */
  first: Map<string, number>;
  /** job → reservation epoch ms (the writer's `reservations` map). */
  reservations: Map<string, number>;
  /** Last fresh open-PR count the writer recorded; null when absent — unknown, never 0. */
  openPrCount: number | null;
  /** Legacy aggregate reserved-capacity tally; null when absent — unknown, never 0. */
  reserved: number | null;
  /** Map entries dropped for per-entry shape violations — context tally. */
  droppedEntries: number;
}

export type MergerateStateParse =
  | { state: 'healthy'; observed: MergerateObservedState }
  | { state: 'corrupt'; detail: string };

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * One map entry's epoch: the writer stamps time.time() seconds as int or
 * float. Accepts finite numbers inside [0, now + skew] — the writer's own
 * `0 <= v <= now` filter plus the sibling feeds' clock-drift tolerance —
 * and rejects bools, strings, NaN and future stamps.
 */
function epochMsOf(value: unknown, nowMs: number): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  const ms = value * 1000;
  if (ms < 0 || ms > nowMs + PARKED_DEP_FUTURE_SKEW_MS) return null;
  return ms;
}

function jobMapOf(
  value: unknown,
  nowMs: number,
  into: Map<string, number>,
): { dropped: number; corrupt: boolean } {
  // Absent or null reads as no evidence — the writer's own non-dict
  // guards reset the same way; any other non-object is schema drift.
  if (value === undefined || value === null) return { dropped: 0, corrupt: false };
  if (!isPlainObject(value)) return { dropped: 0, corrupt: true };
  let dropped = 0;
  for (const [key, epoch] of Object.entries(value)) {
    const ms = STATE_JOB_KEY.test(key) ? epochMsOf(epoch, nowMs) : null;
    if (ms === null) {
      dropped += 1;
      continue;
    }
    into.set(key, ms);
  }
  return { dropped, corrupt: false };
}

function tallyOf(value: unknown): { tally: number | null; corrupt: boolean } {
  if (value === undefined || value === null) return { tally: null, corrupt: false };
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    return { tally: null, corrupt: true };
  }
  return { tally: value, corrupt: false };
}

/**
 * Pure: parse the state file's text into the validated fold shape, or
 * name the corruption. The writer always emits the four keys, but absent
 * keys read as absent evidence (empty maps, null tallies) while present
 * keys with wrong container/scalar types are schema drift — the same
 * split the writer's own isinstance guards make.
 */
export function parseMergerateObserved(text: string, nowMs: number): MergerateStateParse {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { state: 'corrupt', detail: 'the file is not valid JSON' };
  }
  if (!isPlainObject(value)) {
    return { state: 'corrupt', detail: 'the top level is not a JSON object' };
  }
  const first = new Map<string, number>();
  const reservations = new Map<string, number>();
  const firstMap = jobMapOf(value['first'], nowMs, first);
  const reservationMap = jobMapOf(value['reservations'], nowMs, reservations);
  const count = tallyOf(value['count']);
  const reserved = tallyOf(value['reserved']);
  if (firstMap.corrupt || reservationMap.corrupt || count.corrupt || reserved.corrupt) {
    return { state: 'corrupt', detail: 'a present field fails the writer\'s own shape' };
  }
  return {
    state: 'healthy',
    observed: {
      first,
      reservations,
      openPrCount: count.tally,
      reserved: reserved.tally,
      droppedEntries: firstMap.dropped + reservationMap.dropped,
    },
  };
}

// ---------------------------------------------------------------------------
// Journal fold — in-window MERGERATE unparks
// ---------------------------------------------------------------------------

/** One job's worst recorded release wait inside the window. */
export interface MergerateWait {
  job: string;
  waitSeconds: number;
  ms: number;
}

export interface MergerateJournalFold {
  /** In-window unpark-mergerate rows with a usable wait — context total. */
  totalUnparks: number;
  /** Rows whose recorded wait reached the bar — the adverse set. */
  adverseRows: number;
  adverseDays: Set<string>;
  adverseJobs: Set<string>;
  /** Longest recorded adverse wait; null when no adverse row exists. */
  maxWaitSeconds: number | null;
  /** Per-job worst adverse waits, sorted descending — bounded at emit. */
  worst: MergerateWait[];
  /** Rows whose wait did not parse to a safe integer — drift context. */
  unknownWaitRows: number;
}

const newFold = (): MergerateJournalFold => ({
  totalUnparks: 0,
  adverseRows: 0,
  adverseDays: new Set(),
  adverseJobs: new Set(),
  maxWaitSeconds: null,
  worst: [],
  unknownWaitRows: 0,
});

/**
 * Pure: fold parsed journal rows into the merge-rate release tally.
 * Only rows inside [nowMs - windowHours, nowMs + skew] count; the file
 * is append-ordered so per-job worst waits dedupe by keeping the max.
 * Rows below the wait bar still count toward totalUnparks — they are
 * the gate's healthy pacing, quoted as context, never a cell.
 */
export function foldMergerateUnparks(
  rows: readonly ParkedDepRow[],
  nowMs: number,
  windowHours: number = PARKED_DEP_WINDOW_HOURS,
  waitBarSeconds: number = MERGERATE_WAIT_BAR_SECONDS,
): MergerateJournalFold {
  const since = nowMs - windowHours * 3_600_000;
  const until = nowMs + PARKED_DEP_FUTURE_SKEW_MS;
  const fold = newFold();
  const perJob = new Map<string, MergerateWait>();
  for (const row of rows) {
    if (row.kind !== 'unpark-mergerate') continue;
    if (row.ms < since || row.ms > until) continue;
    fold.totalUnparks += 1;
    if (row.waitSeconds === null) {
      fold.unknownWaitRows += 1;
      continue;
    }
    if (row.waitSeconds < waitBarSeconds) continue;
    fold.adverseRows += 1;
    fold.adverseDays.add(row.utcDay);
    fold.adverseJobs.add(row.job);
    fold.maxWaitSeconds = Math.max(fold.maxWaitSeconds ?? 0, row.waitSeconds);
    const prior = perJob.get(row.job);
    if (prior === undefined || row.waitSeconds > prior.waitSeconds) {
      perJob.set(row.job, { job: row.job, waitSeconds: row.waitSeconds, ms: row.ms });
    }
  }
  fold.worst = [...perJob.values()].sort(
    (a, b) => b.waitSeconds - a.waitSeconds || a.job.localeCompare(b.job),
  );
  return fold;
}

/** One currently-tracked parked job's recorded wait, sorted material for prompts. */
export interface ParkedWait {
  job: string;
  waitMs: number;
  firstMs: number;
}

/**
 * Pure: the state file's first map as wait records, longest first.
 * Entries the parser already validated are all usable; waits clamp at
 * zero so a same-tick observation never reads negative.
 */
export function parkedWaits(observed: MergerateObservedState, nowMs: number): ParkedWait[] {
  const out: ParkedWait[] = [];
  for (const [job, firstMs] of observed.first) {
    out.push({ job, waitMs: Math.max(0, nowMs - firstMs), firstMs });
  }
  return out.sort((a, b) => b.waitMs - a.waitMs || a.job.localeCompare(b.job));
}

// ---------------------------------------------------------------------------
// Item composition
// ---------------------------------------------------------------------------

type CellKind = 'stall' | 'parked' | 'corrupt';

function itemId(kind: CellKind, repo: string): string {
  const hash = createHash('sha256').update(`mergerate-park:${kind}:${repo.toLowerCase()}`).digest('hex').slice(0, 16);
  return `mergerate-park-${kind}-${hash}`;
}

function makeItem(kind: CellKind, repo: string, title: string, prompt: string): CloudBacklogItem {
  return {
    id: itemId(kind, repo),
    title: title.slice(0, MAX_TITLE_CHARS),
    prompt,
    area: 'mergerate-park',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

const truncationNote = (truncated: boolean): string =>
  truncated ? ' The journal tail was truncated, so these counts cover only the retained bytes — treat every tally as a lower bound.' : '';

const NO_CHANGE = 'If the window has rolled forward, the jobs have since unparked or merged, the open-PR count has fallen under the ceiling, the state file has been rewritten healthy, or the cause is owner-side or pinned ops machinery — report no-change and name the evidence.';

const EVIDENCE = 'The evidence is the fleet runs directory (~/.ashlr-runs or $ASHLR_RUNS_DIR): queue/mergerate-observed.json, the atomic state file contrib/mac/restock.py rewrites inside ready.lock on every mutating run that reaches its merge-rate recovery block ({"first": per-job first-observed-parked epoch seconds, "reservations": per-job recovery capacity holds, "reserved": legacy aggregate tally, "count": last fresh open-PR count}); the runs-root dispatch-events.log\'s \'UNPARK <job> reason=MERGERATE observed_wait_seconds=<n>\' rows, one per job the recovery gate releases; and the phantom-open-prs "<epoch> <n>" cache the gate\'s count field mirrors. Until now the state file had no reader at all and the MERGERATE unpark rows were folded only as a context tally by parked-dep-backlog.ts — `phm fleet parked --json` and the ops queue view are point-in-time projections with no wait history. The pinned writer is contrib/mac/restock.py; this repo owns the readers, the queue contract and the improvement loop.';

const GATE_CONTRACT = 'The merge-rate recovery gate (restock.py, inside ready.lock) releases PARKED-MERGERATE rows FIFO by first-observed parking time, bounded each mutating run by budget = max(0, 150 - count - reserved - len(reservations)) where count is the dispatcher\'s phantom-open-prs cache (fresh under ten minutes or the gate fails closed), reserved is a legacy aggregate tally that only drains, and reservations are per-job capacity holds; at saturation one hourly probe may recover through the mergerate-recovery-at cooldown. observed_wait_seconds and the first map both measure from first OBSERVED parked — a lower bound on real wait.';

function ageText(ageMs: number | null): string {
  if (ageMs === null || !Number.isFinite(ageMs) || ageMs < 0) return 'an unknown age';
  const minutes = Math.floor(ageMs / 60_000);
  if (minutes < 60) return `${minutes} minute(s)`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours} hour(s)`;
  return `${Math.floor(hours / 24)} day(s)`;
}

function waitText(seconds: number): string {
  if (seconds < 3_600) return `${Math.max(1, Math.round(seconds / 60))} minute(s)`;
  const hours = seconds / 3_600;
  return `${hours >= 10 ? Math.round(hours) : Math.round(hours * 10) / 10} hour(s)`;
}

/** One wait record quoted inside a prompt — job id plus seconds waited. */
export interface WaitQuote {
  job: string;
  waitSeconds: number;
}

function jobsText(waits: readonly WaitQuote[]): string {
  const shown = waits.slice(0, PROMPT_JOBS_MAX)
    .map((w) => `${w.job} (~${waitText(w.waitSeconds)})`)
    .join(', ');
  return waits.length > PROMPT_JOBS_MAX ? `${shown}, and ${waits.length - PROMPT_JOBS_MAX} more` : shown;
}

function stateContext(observed: MergerateObservedState, fileAgeMs: number | null): string {
  const parts: string[] = [];
  parts.push(`queue/mergerate-observed.json was last written ${ageText(fileAgeMs)} ago and currently tracks ${observed.first.size} job(s) in its first-observed map${observed.droppedEntries > 0 ? ` (${observed.droppedEntries} malformed entr${observed.droppedEntries === 1 ? 'y' : 'ies'} dropped)` : ''}.`);
  parts.push(observed.openPrCount === null
    ? 'Its count field is absent — the open-PR depth behind the gate is unknown, never zero.'
    : `Its count field last recorded ${observed.openPrCount} open PR(s) — the writer refreshes it only on a fresh phantom-open-prs read and the file carries no per-field timestamp, so its age is unknown.`);
  parts.push(observed.reserved === null
    ? 'Its reserved tally is absent — unknown, never zero.'
    : `Its reserved tally reads ${observed.reserved} with ${observed.reservations.size} recorded reservation(s).`);
  return parts.join(' ');
}

function stallPrompt(
  fold: MergerateJournalFold,
  observed: MergerateObservedState | null,
  fileAgeMs: number | null,
  fileState: 'healthy' | 'missing' | 'degraded' | 'corrupt',
  repo: string,
  journalTruncated: boolean,
): string {
  const quick = fold.totalUnparks - fold.adverseRows - fold.unknownWaitRows;
  const stateNote = observed !== null
    ? stateContext(observed, fileAgeMs)
    : fileState === 'missing'
      ? 'The state file is absent this refresh — the gate has not recorded a mutating run, so no current-park claims are made.'
      : 'The state file was unreadable or corrupt this refresh, so no current-park claims are made.';
  return [
    `Merge-rate recovery on ${repo} keeps releasing PARKED-MERGERATE jobs only after multi-hour waits — the fleet's merge capacity is the bottleneck the improvement loop merges through.`,
    '',
    `Inside the ${PARKED_DEP_WINDOW_HOURS}-hour journal window the ledger recorded ${fold.adverseRows} UNPARK reason=MERGERATE row(s) at or past the ${waitText(MERGERATE_WAIT_BAR_SECONDS)} wait bar across ${fold.adverseDays.size} distinct UTC day(s), behind ${fold.adverseJobs.size} distinct job(s) (window totals: ${fold.totalUnparks} mergerate unparks, ${Math.max(0, quick)} quicker releases, longest recorded wait ${fold.maxWaitSeconds === null ? 'unknown' : waitText(fold.maxWaitSeconds)}). Worst recorded waits: ${fold.worst.length === 0 ? 'none' : jobsText(fold.worst)}`,
    '',
    'Each wait is time since the job\'s first OBSERVED parked pass — a lower bound on its real wait.',
    '',
    EVIDENCE,
    '',
    GATE_CONTRACT,
    '',
    `${stateNote} Sustained waits mean the 150-open-PR recovery budget stays spent: either the open-PR count keeps sitting at the ceiling because merges are not draining (merge queue, auto-merge pass, review latency — check metrics/merge-events.jsonl and merged-per-day.jsonl trends and \`phm fleet parked --json\` for the live parked set), or the ceiling itself is miscalibrated — docs/CONSTRAINT-AUDIT.md already flags the 150 recovery cap against the 400 publish-drip cap as RQ-OPENPR-CAP-MERGE-1. Find which side is wrong and fix what lives in this repository; if the saturation is honest merge-pipeline throughput, name the measured bottleneck. ${NO_CHANGE}${truncationNote(journalTruncated)}`,
  ].join('\n');
}

function parkedPrompt(
  starved: readonly ParkedWait[],
  observed: MergerateObservedState,
  fileAgeMs: number | null,
  repo: string,
): string {
  const oldest = starved[0]!;
  const quotes = starved.map((w) => ({ job: w.job, waitSeconds: w.waitMs / 1000 }));
  return [
    `${starved.length} Phantom job(s) on ${repo} remain PARKED-MERGERATE with first-observed waits at or past ${waitText(MERGERATE_STILL_WAIT_BAR_SECONDS)} — oldest ${oldest.job} at ~${waitText(oldest.waitMs / 1000)}.`,
    '',
    `The state file's first map currently tracks ${observed.first.size} job(s); ${starved.length} of them carry recorded waits at or past the ${waitText(MERGERATE_STILL_WAIT_BAR_SECONDS)} bar: ${jobsText(quotes)}. These waits measure from first OBSERVED parked — a lower bound on real wait.`,
    '',
    EVIDENCE,
    '',
    GATE_CONTRACT,
    '',
    `${stateContext(observed, fileAgeMs)} This is snapshot evidence: the file is rewritten on every mutating restock pass, so a stale write means the queue has not been mutated — verify the live parked set with \`phm fleet parked --json\` and the open-PR depth behind the gate before acting, and treat jobs already unparked or merged as resolved. If the parked rows still stand, the same merge-capacity investigation applies — the recovery budget stays spent while the open-PR count sits at the ceiling. ${NO_CHANGE}`,
  ].join('\n');
}

function corruptPrompt(detail: string, repo: string): string {
  return [
    `queue/mergerate-observed.json on ${repo} fails to read or parse — ${detail} — and restock.py's recovery gate resets its memory every pass.`,
    '',
    'The writer\'s json.loads failure path treats the file as {} and rewrites it fresh: first-observation waits reset (every parked job\'s recorded wait restarts at zero), and every capacity reservation is dropped — the per-job holds that stop repeated ticks from spending the same 150-open-PR recovery budget twice. A persistently corrupt file is therefore not just missing data; it is the double-spend protection failing open.',
    '',
    EVIDENCE,
    '',
    GATE_CONTRACT,
    '',
    `Find why the atomic write produces an unreadable or wrongly-shaped file: a torn replace, a schema change in restock.py's observed dict this feed does not know, or a hand-edited file. Check the file directly under the runs dir, diff the writer's observed keys against the pinned shape ({first, reservations, reserved, count}), and confirm restock.py still reaches its locked state-write block. If the file is healthy now or the corruption was a one-off torn write — report no-change and name the evidence. ${NO_CHANGE}`,
  ].join('\n');
}

export interface MergerateParkItemsOptions {
  /** Backlog target in owner/name form; the journals describe the fleet repo only. */
  repo: string;
  /** Journal override (default: <runsDir>/dispatch-events.log). */
  journalPath?: string;
  /** State-file override (default: <runsDir>/queue/mergerate-observed.json). */
  statePath?: string;
  /** Runs dir for the defaults; $ASHLR_RUNS_DIR wins when set. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Most items one call emits (default MERGERATE_PARK_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Clock anchoring the window and wait math (default: now). */
  now?: Date;
}

/**
 * Backlog items for merge-rate park starvation: recurring multi-hour
 * release waits in the journal, day-scale waits in the recovery state
 * file, and a corrupt state file that silently resets the gate's
 * memory. Total: any read or fold failure yields no items for the
 * affected side rather than throwing into discovery.
 */
export async function mergerateParkBacklogItems(opts: MergerateParkItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    if (!CLOUD_REPO_PATTERN.test(repo)) return [];
    const nowMs = (opts.now ?? new Date()).getTime();
    const home = opts.homeDir ?? homedir();
    const runsDir = opts.runsDir ?? process.env['ASHLR_RUNS_DIR'] ?? join(home, '.ashlr-runs');
    const journalPath = opts.journalPath ?? join(runsDir, MERGERATE_EVENTS_RELATIVE);
    const statePath = opts.statePath ?? join(runsDir, MERGERATE_STATE_RELATIVE);

    const [journalTail, stateSource] = await Promise.all([
      readLedgerTail(journalPath, PARKED_DEP_TAIL_BYTES),
      readSource(statePath, MERGERATE_STATE_MAX_BYTES, false),
    ]);

    // State side: healthy parse, corrupt drift, or honest absence.
    let observed: MergerateObservedState | null = null;
    let stateCorruptDetail: string | null = null;
    let fileState: 'healthy' | 'missing' | 'degraded' | 'corrupt' = 'missing';
    let fileAgeMs: number | null = null;
    if (stateSource.state === 'healthy') {
      const parsed = parseMergerateObserved(stateSource.text, nowMs);
      if (parsed.state === 'healthy') {
        observed = parsed.observed;
        fileState = 'healthy';
      } else {
        stateCorruptDetail = parsed.detail;
        fileState = 'corrupt';
      }
      try {
        const stat = await lstat(statePath);
        fileAgeMs = nowMs - stat.mtimeMs;
      } catch {
        fileAgeMs = null;
      }
    } else if (stateSource.state === 'degraded') {
      stateCorruptDetail = 'the file exists but could not be read as a regular file within the byte bound';
      fileState = 'degraded';
    }
    // 'missing' is absence, not corruption — the gate has not recorded a mutating run.

    const items: CloudBacklogItem[] = [];

    // Journal side: recurring adverse release waits.
    if (journalTail.state === 'read') {
      const journalFold = foldMergerateUnparks(parseParkedDepJournal(journalTail.text).rows, nowMs);
      if (
        journalFold.adverseRows >= MERGERATE_STALL_MIN_ROWS
        && journalFold.adverseDays.size >= MERGERATE_STALL_MIN_DAYS
      ) {
        items.push(makeItem(
          'stall',
          repo,
          `Merge-rate recovery keeps releasing parked jobs only after multi-hour waits`,
          stallPrompt(journalFold, observed, fileAgeMs, fileState, repo, journalTail.truncated),
        ));
      }
    }

    // State side: day-scale waits still standing, or the corrupt drift cell.
    if (stateCorruptDetail !== null) {
      items.push(makeItem(
        'corrupt',
        repo,
        `mergerate-observed.json state is unreadable — merge-rate recovery loses its memory`,
        corruptPrompt(stateCorruptDetail, repo),
      ));
    } else if (observed !== null) {
      const starved = parkedWaits(observed, nowMs)
        .filter((w) => w.waitMs >= MERGERATE_STILL_WAIT_BAR_SECONDS * 1000);
      if (starved.length > 0) {
        items.push(makeItem(
          'parked',
          repo,
          `${starved.length} Phantom job(s) still merge-rate parked past ${waitText(MERGERATE_STILL_WAIT_BAR_SECONDS)}`,
          parkedPrompt(starved, observed, fileAgeMs, repo),
        ));
      }
    }

    const limit = Math.max(1, Math.min(opts.limit ?? MERGERATE_PARK_MAX_ITEMS, MERGERATE_PARK_ITEM_HARD_MAX));
    return items.slice(0, limit);
  } catch {
    return [];
  }
}
