/**
 * restock-precheck-parked.json park state → self-improvement backlog items.
 *
 * The fleet restocker (contrib/mac/restock.py — pinned, Security-reviewed
 * ops machinery installed through contrib/mac/install.sh and driven by
 * selfrun.sh / the dispatcher's restock trigger) runs the shared
 * empty-run precheck (contrib/mac/launch_precheck.py over the pinned
 * contrib/precheck.sh) on each router-queue.md READY candidate BEFORE
 * admitting it to ready.tsv. Exit codes 11, 12 and 13 — open PRs and
 * legacy existence heuristics that are not acceptance evidence, and the
 * unproven-completion verdict — park the row instead of queueing it:
 * the job stays READY in router-queue.md and every later pass skips it
 * while its recorded retry deadline is ahead, then re-runs the precheck
 * on the doubling backoff (1, 2, 4 … 60 minutes, the attempt count
 * capped at seven — past the cap the job keeps cycling hourly).
 *
 * The park state lives in queue/restock-precheck-parked.json under the
 * runs directory (~/.ashlr-runs or $ASHLR_RUNS_DIR): one flat JSON
 * object mapping job id to {key, count, retry_at, code, reason}, where
 * key is the sha256 of the queue line plus prompt (revised work resets
 * the count, so a high count means the SAME spec kept failing), count
 * is the writer's own attempt counter, retry_at the epoch-second
 * deadline, and code/reason the recorded precheck verdict. The writer
 * rewrites the whole file atomically each non-dry pass and prunes it
 * to jobs still READY in router-queue.md.
 *
 * Until now the file had no reader anywhere in src/. Its dispatchd
 * sibling — queue/precheck-parked.json plus the jobs.jsonl
 * precheck_parked metric rows — IS folded (precheckParkBacklogItems),
 * but that path only sees jobs that reached ready.tsv: a restock park
 * happens earlier, at pick time, and leaves NO jobs.jsonl row, no
 * precheck-skips.tsv row and no dispatch-events.log line — restock's
 * skips tally exists only in its transient per-run stdout. A job whose
 * spec keeps failing the pick-time precheck is therefore invisible to
 * the whole self-improvement loop: no outcome rows, no friction
 * tallies, no router outcome fold, while it quietly consumes one of the
 * pass's bounded precheck slots every hour at the ladder's cap.
 * restockPrecheckParkBacklogItems carries the recorded parked set into
 * discoverBacklog so `phm improve discover` and the scheduler's
 * autoDiscover queue the investigation exactly like the sibling
 * fleet-evidence feeds beside it.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. The file is read once through readLedgerFile's bounded
 *    no-follow read; nothing is written and no process, network or
 *    launchctl is touched. A missing, unreadable, oversized or
 *    non-regular file yields no items — a fresh install whose restocker
 *    has not run, or a host with RESTOCK_OFF, simply has no evidence.
 *  - The document counts only under the writer's contract: a plain
 *    JSON object (json.dumps shape — never JSONL) whose values are
 *    records carrying a string `key`, an integer `count` in 1..7 and an
 *    integer `retry_at` >= 0 — the same fields restock.py's own loader
 *    requires before it trusts an entry. `code` stays an optional
 *    number and `reason` an optional string; every other shape —
 *    malformed JSON, arrays, off-type or out-of-range fields — is
 *    skipped and counted, never guessed.
 *  - The file is a snapshot, not a journal: an entry records the LAST
 *    park, and count is the recurrence evidence. lastParkAt is derived
 *    exactly — the writer sets retry_at = park_time + min(3600,
 *    60 * 2^(count-1)) — so each entry still names when its recorded
 *    park happened. Entries absent from the file either passed the
 *    precheck, left router-queue.md, or the writer has not run since;
 *    the feed says so instead of assuming the parked set is current.
 *  - Emission needs recorded depth, not mere presence: one job cell per
 *    entry at the ladder cap (count 7 — hourly churn with no deeper
 *    rung left), and one signature cell per (code, reason) pair holding
 *    at least two distinct jobs at count >= 5. A single mid-ladder park
 *    is ordinary backoff and stays silent.
 *  - The writer is ops-side: restock.py, launch_precheck.py and
 *    precheck.sh are pinned, Security-reviewed machinery agents never
 *    edit live, and this feed reads the install's record regardless of
 *    which revision is pinned. Prompts therefore scope the fix to what
 *    this repository owns — the queue producers minting the specs, the
 *    job text the precheck reads, the detectors and dedup in
 *    src/core/queue — and keep pinned/owner-side causes named as
 *    evidence, not assumed away.
 *  - Dedup is downstream. The item id hashes the cell identity (the
 *    job id, or the code+reason signature — never the counts or
 *    timestamps), so a refresh re-derives the same id while the parks
 *    persist and a recovered queue simply stops re-adding.
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { readLedgerFile } from '../router/outcomes.js';
import { scrubSecrets } from '../util/scrub.js';

/** The fleet's own repository label: restock park evidence is this install's machinery, never another target's. */
const FLEET_REPO_NAME = 'phantom';
/** Items one call may emit; parked signatures are a small set. */
export const RESTOCK_PRECHECK_PARK_MAX_ITEMS = 8;
/**
 * A job cell emits only at the writer's attempt cap: count is clamped
 * at seven and the retry interval is then the one-hour ceiling forever,
 * so a capped entry is a job cycling the ladder with no deeper rung.
 */
export const RESTOCK_PRECHECK_PARK_CAP_COUNT = 7;
/**
 * A signature cell emits only when at least this many distinct jobs sit
 * at count >= RESTOCK_PRECHECK_PARK_CHRONIC_COUNT inside one
 * (code, reason) pair — deep-ladder recurrence across jobs, the same
 * "recurring, not incidental" bar the sibling feeds apply.
 */
export const RESTOCK_PRECHECK_PARK_CHRONIC_COUNT = 5;
export const RESTOCK_PRECHECK_PARK_MIN_CHRONIC_JOBS = 2;
/**
 * The writer's backoff ladder, seconds: retry_at = park_time +
 * min(3600, 60 * 2^(count-1)). Count is capped at seven, so the deepest
 * rung is the one-hour ceiling.
 */
export const RESTOCK_PRECHECK_PARK_BACKOFF_CAP_S = 3600;
function parkBackoffSeconds(count: number): number {
  return Math.min(RESTOCK_PRECHECK_PARK_BACKOFF_CAP_S, 60 * 2 ** (count - 1));
}
/** The document scales with the parked set; ~150 bytes per entry keeps even a deep park list far under this. */
const PARK_STATE_MAX_BYTES = 1024 * 1024;
/** Journal path under the runs dir: queue/restock-precheck-parked.json, the writer's own location. */
export const RESTOCK_PRECHECK_PARK_RELATIVE = join('queue', 'restock-precheck-parked.json');
/** Job ids name queue rows; the same bounded shape the sibling jobs-ledger readers enforce. */
const SAFE_JOB_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** Recorded reason/code text is untrusted ledger content; flatten, scrub and cap before quoting. */
const MAX_REASON_CHARS = 120;
/** Example job ids quoted inside one prompt. */
const MAX_EXAMPLES = 5;
/** Recorded (code, reason) signature tallies quoted inside one prompt. */
const MAX_PROMPT_TALLIES = 6;
/** Park-count distribution quoted inside one prompt. */
const MAX_COUNT_BUCKETS = 4;

export interface RestockPrecheckParkItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Runs dir holding queue/restock-precheck-parked.json; $ASHLR_RUNS_DIR wins when set. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Document override (default: <runsDir>/queue/restock-precheck-parked.json). */
  parkPath?: string;
  /** Most items one call emits (default RESTOCK_PRECHECK_PARK_MAX_ITEMS). */
  limit?: number;
}

/** The repository name the fleet machinery records: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** Journal-recorded strings are unbounded text; flatten, scrub and cap before use. */
function fieldText(value: string, max: number): string {
  return scrubSecrets(value).replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, max);
}

const isoOrNull = (ms: number | null): string | null => (ms === null ? null : new Date(ms).toISOString());

// ---------------------------------------------------------------------------
// Document — the writer's contract, validated entry by entry
// ---------------------------------------------------------------------------

/** One validated park entry: the last recorded pick-time precheck park for a job. */
export interface RestockPrecheckParkEntry {
  /** The queue job id (the document's own key). */
  job: string;
  /** The writer's attempt counter, 1..7 — same-spec recurrence, capped. */
  count: number;
  /** Recorded precheck exit code (11|12|13 from the live writer), or null when the entry carried none. */
  code: number | null;
  /** Recorded precheck reason, sanitized; 'unrecorded reason' when absent or blank. */
  reason: string;
  /** The recorded retry deadline, epoch ms. */
  retryAtMs: number;
  /**
   * The recorded park time, derived exactly: retry_at minus the writer's
   * own backoff for this count. Null only when the arithmetic lands
   * before the epoch (off-contract input the loader would still keep).
   */
  lastParkAtMs: number | null;
}

/**
 * Pure: validate the park-state document against the writer's contract.
 * restock.py loads the file as a flat {job: entry} object and keeps only
 * entries whose key is a string, whose count is an int in 1..7 and whose
 * retry_at is an int >= 0; `code` and `reason` ride along when the park
 * call recorded them. Entries failing that contract — and non-record
 * values — are skipped and counted, never guessed.
 */
export function parseRestockPrecheckParkDocument(text: string): {
  entries: RestockPrecheckParkEntry[];
  malformed: number;
} {
  let doc: unknown;
  try { doc = JSON.parse(text); } catch { return { entries: [], malformed: 1 }; }
  if (!isRecord(doc)) return { entries: [], malformed: 1 };
  const entries: RestockPrecheckParkEntry[] = [];
  let malformed = 0;
  for (const [job, value] of Object.entries(doc)) {
    if (!SAFE_JOB_ID.test(job) || !isRecord(value)) { malformed++; continue; }
    const key = value['key'];
    const count = value['count'];
    const retryAt = value['retry_at'];
    if (typeof key !== 'string' || key === '' ||
        typeof count !== 'number' || !Number.isInteger(count) || count < 1 || count > RESTOCK_PRECHECK_PARK_CAP_COUNT ||
        typeof retryAt !== 'number' || !Number.isInteger(retryAt) || retryAt < 0) {
      malformed++;
      continue;
    }
    const rawCode = value['code'];
    const code = typeof rawCode === 'number' && Number.isInteger(rawCode) ? rawCode : null;
    const rawReason = value['reason'];
    const reason = typeof rawReason === 'string' && rawReason.trim() !== ''
      ? fieldText(rawReason, MAX_REASON_CHARS) || 'unrecorded reason'
      : 'unrecorded reason';
    const retryAtMs = retryAt * 1000;
    const lastParkSec = retryAt - parkBackoffSeconds(count);
    entries.push({
      job,
      count,
      code,
      reason,
      retryAtMs,
      lastParkAtMs: lastParkSec >= 0 ? lastParkSec * 1000 : null,
    });
  }
  return { entries, malformed };
}

// ---------------------------------------------------------------------------
// Cells — recorded depth only
// ---------------------------------------------------------------------------

/** The two recorded park shapes; they need different fixes so they never share a cell. */
export type RestockPrecheckParkKind = 'job' | 'reason';

/** One emitted park cell: a job at the ladder cap, or a recurring (code, reason) signature. */
export interface RestockPrecheckParkCell {
  kind: RestockPrecheckParkKind;
  /** job cells: the job id parked at the cap. */
  job: string;
  /** reason cells: the recorded precheck exit code ('unrecorded code' when absent). */
  code: string;
  /** reason cells: the recorded reason ('unrecorded reason' when absent). */
  reason: string;
  /** reason cells: distinct chronic jobs inside the signature; job cells: the entry's count. */
  count: number;
  /** The cell's recorded park entries (chronic members only). */
  entries: RestockPrecheckParkEntry[];
  /** Deepest recorded count inside the cell. */
  maxCount: number;
  /** Up to MAX_EXAMPLES fleet-shaped job ids. */
  jobs: string[];
  /** ISO bounds of the cell's derived last-park times; nulls omitted. */
  firstPark: string | null;
  lastPark: string | null;
  /** The soonest recorded retry deadline inside the cell. */
  nextRetry: string | null;
}

function chronicEntries(entries: readonly RestockPrecheckParkEntry[]): RestockPrecheckParkEntry[] {
  return entries.filter((e) => e.count >= RESTOCK_PRECHECK_PARK_CHRONIC_COUNT);
}

/**
 * Pure: emit-worthy cells. Job cells need the ladder cap; reason cells
 * need at least RESTOCK_PRECHECK_PARK_MIN_CHRONIC_JOBS distinct jobs at
 * count >= RESTOCK_PRECHECK_PARK_CHRONIC_COUNT sharing one (code,
 * reason) signature. Sorted deepest-first, job cells ahead of reason
 * cells on a tie.
 */
export function restockPrecheckParkCells(entries: readonly RestockPrecheckParkEntry[]): RestockPrecheckParkCell[] {
  const cells: RestockPrecheckParkCell[] = [];
  const signatures = new Map<string, RestockPrecheckParkEntry[]>();
  for (const entry of chronicEntries(entries)) {
    if (entry.count >= RESTOCK_PRECHECK_PARK_CAP_COUNT) {
      cells.push({
        kind: 'job',
        job: entry.job,
        code: entry.code === null ? 'unrecorded code' : String(entry.code),
        reason: entry.reason,
        count: entry.count,
        entries: [entry],
        maxCount: entry.count,
        jobs: [entry.job],
        firstPark: isoOrNull(entry.lastParkAtMs),
        lastPark: isoOrNull(entry.lastParkAtMs),
        nextRetry: isoOrNull(entry.retryAtMs),
      });
      continue;
    }
    const sig = JSON.stringify([entry.code, entry.reason]);
    const list = signatures.get(sig);
    if (list === undefined) signatures.set(sig, [entry]);
    else list.push(entry);
  }
  for (const list of signatures.values()) {
    const jobs = new Set(list.map((e) => e.job));
    if (jobs.size < RESTOCK_PRECHECK_PARK_MIN_CHRONIC_JOBS) continue;
    const first = list[0]!;
    const parks = list.map((e) => e.lastParkAtMs).filter((ms): ms is number => ms !== null);
    cells.push({
      kind: 'reason',
      job: '',
      code: first.code === null ? 'unrecorded code' : String(first.code),
      reason: first.reason,
      count: jobs.size,
      entries: list,
      maxCount: Math.max(...list.map((e) => e.count)),
      jobs: [...jobs].slice(0, MAX_EXAMPLES),
      firstPark: parks.length === 0 ? null : isoOrNull(Math.min(...parks)),
      lastPark: parks.length === 0 ? null : isoOrNull(Math.max(...parks)),
      nextRetry: isoOrNull(Math.min(...list.map((e) => e.retryAtMs))),
    });
  }
  return cells.sort((a, b) =>
    b.count - a.count || b.maxCount - a.maxCount ||
    (a.kind === b.kind ? 0 : a.kind === 'job' ? -1 : 1) ||
    a.code.localeCompare(b.code) || a.reason.localeCompare(b.reason) || a.job.localeCompare(b.job));
}

// ---------------------------------------------------------------------------
// Item builders
// ---------------------------------------------------------------------------

const EVIDENCE = 'The evidence is queue/restock-precheck-parked.json under the fleet runs directory (~/.ashlr-runs or $ASHLR_RUNS_DIR): the restocker\'s own pick-time park ledger — one {job: {key, count, retry_at, code, reason}} entry per router-queue.md row its shared precheck (contrib/mac/launch_precheck.py over the pinned contrib/precheck.sh) refused to admit to ready.tsv, rewritten atomically each non-dry pass and pruned to rows still READY. Unlike the dispatchd-side park path — queue/precheck-parked.json plus the jobs.jsonl precheck_parked metric rows precheckParkBacklogItems folds — a restock park happens before the job ever reaches ready.tsv, so it leaves no jobs.jsonl row, no precheck-skips.tsv row and no dispatch-events.log line: this file is the only durable record.';

function countBuckets(entries: readonly RestockPrecheckParkEntry[]): string {
  const buckets = new Map<number, number>();
  for (const e of entries) buckets.set(e.count, (buckets.get(e.count) ?? 0) + 1);
  return [...buckets.entries()]
    .sort((a, b) => b[0] - a[0])
    .slice(0, MAX_COUNT_BUCKETS)
    .map(([count, n]) => `count ${count} ×${n}`)
    .join(', ');
}

function signatureTallies(entries: readonly RestockPrecheckParkEntry[]): string {
  const tallies = new Map<string, number>();
  for (const e of entries) {
    const sig = `code ${e.code === null ? 'unrecorded' : e.code} / ${e.reason}`;
    tallies.set(sig, (tallies.get(sig) ?? 0) + 1);
  }
  return [...tallies.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, MAX_PROMPT_TALLIES)
    .map(([sig, n]) => `'${sig}' ×${n}`)
    .join(', ');
}

function cellPrompt(cell: RestockPrecheckParkCell, totalParked: number, malformed: number): string {
  const scope = cell.kind === 'job'
    ? `Job ${cell.job} has been parked at the backoff ladder's cap — attempt count ${cell.count} of ${RESTOCK_PRECHECK_PARK_CAP_COUNT}, the deepest rung, after which the writer retries it once an hour forever while the same spec keeps failing the pick-time precheck.`
    : `${cell.count} distinct jobs share one recorded park signature — precheck code ${cell.code}, reason '${cell.reason}' — each at attempt count ${RESTOCK_PRECHECK_PARK_CHRONIC_COUNT} or deeper (deepest recorded: ${cell.maxCount} of ${RESTOCK_PRECHECK_PARK_CAP_COUNT}).`;
  const jobs = cell.jobs.length === 0 ? '' : ` Recorded job ids include: ${cell.jobs.join(', ')}.`;
  const times = [
    cell.firstPark !== null && cell.lastPark !== null && cell.firstPark !== cell.lastPark
      ? `recorded parks span ${cell.firstPark} to ${cell.lastPark}`
      : cell.lastPark !== null ? `last recorded park ${cell.lastPark}` : null,
    cell.nextRetry !== null ? `soonest recorded retry deadline ${cell.nextRetry}` : null,
  ].filter((s): s is string => s !== null).join('; ');
  const floor = malformed > 0 ? ` ${malformed} entr${malformed === 1 ? 'y' : 'ies'} failed the writer's contract and ${malformed === 1 ? 'was' : 'were'} skipped.` : '';
  const snapshot = ` The file currently records ${totalParked} parked entr${totalParked === 1 ? 'y' : 'ies'}${floor} — a snapshot, not a journal: entries absent from it either passed the precheck, left router-queue.md, or the writer has not run since, and the feed cannot tell which.`;
  return [
    `Phantom's restocker keeps parking jobs at pick time — work the queue minted never reaches ready.tsv, so no lane slot, no agent run and no jobs.jsonl receipt ever records the stall.`,
    '',
    `${scope}${jobs}`,
    '',
    EVIDENCE,
    '',
    `The writer is contrib/mac/restock.py — pinned, Security-reviewed ops machinery agents never edit live — calling the shared precheck whose exit codes park: 11 and 12 record open-PR and legacy-existence evidence the writer's own comment calls "not acceptance evidence", and 13 is the unproven-completion verdict whose recorded reasons are files_and_tests_exist, symbols_defined or invalid_or_unknown_receipt. count is the writer's attempt counter tied to the task content's sha256 key, so a deep count means the SAME spec kept failing — revised work resets to 1. Recorded count distribution inside the cell: ${countBuckets(cell.entries)}. Signature tallies inside the cell: ${signatureTallies(cell.entries)}.${times === '' ? '' : ` ${times}.`}${snapshot}`,
    '',
    `Find which side owns the stall before changing anything: read the example job ids' specs in router-queue.md and their prompts — does the acceptance evidence the precheck wants genuinely not exist yet, or does it exist in a shape the detectors cannot see (an open PR that is really this work, files present under different names, symbols defined but not greppable)? Check whether the same (code, reason) signature recurring means producers keep minting work master already satisfies — queuegen proposals, backlog-discovered items, recut prompts — or one precheck rule misfiring on a class of jobs; the precheck contract itself lives in the pinned contrib/precheck.sh and launch_precheck.py, so a receipt-contract drift is a Security re-pin finding to name, never something to weaken from a session. If the parked set is now empty, the jobs passed or left the queue, or a restocker revision replaced the writer — report no-change and name the evidence.`,
  ].join('\n');
}

function cellTitle(cell: RestockPrecheckParkCell): string {
  const base = cell.kind === 'job'
    ? `Restock precheck parked ${cell.job} at the backoff cap`
    : `Restock precheck keeps parking jobs — code ${cell.code} '${cell.reason}'`;
  return base.slice(0, MAX_TITLE_CHARS);
}

function cellId(cell: RestockPrecheckParkCell): string {
  const key = cell.kind === 'job' ? `job:${cell.job}` : `reason:${cell.code}:${cell.reason}`;
  return `fleet-restock-precheck-park-${createHash('sha256').update(`restock-precheck-park:${key}`).digest('hex').slice(0, 16)}`;
}

/**
 * Backlog items for the restocker's recorded pick-time park set. Total:
 * any read or parse failure yields no items rather than throwing into
 * discovery.
 */
export async function restockPrecheckParkBacklogItems(
  opts: RestockPrecheckParkItemsOptions,
): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const home = opts.homeDir ?? homedir();
    // Same precedence the sibling fleet-evidence feeds apply: explicit
    // dir, then a non-empty ASHLR_RUNS_DIR, then ~/.ashlr-runs.
    const envRuns = process.env['ASHLR_RUNS_DIR']?.trim();
    const runsDir = opts.runsDir ?? (envRuns !== undefined && envRuns !== '' ? envRuns : join(home, '.ashlr-runs'));
    const parkPath = opts.parkPath ?? join(runsDir, RESTOCK_PRECHECK_PARK_RELATIVE);

    const read = await readLedgerFile(parkPath, PARK_STATE_MAX_BYTES);
    if (read.state !== 'read') return [];
    const { entries, malformed } = parseRestockPrecheckParkDocument(read.text);
    if (entries.length === 0) return [];

    const cells = restockPrecheckParkCells(entries);
    if (cells.length === 0) return [];
    const limit = Math.max(1, Math.min(opts.limit ?? RESTOCK_PRECHECK_PARK_MAX_ITEMS, RESTOCK_PRECHECK_PARK_MAX_ITEMS));
    return cells.slice(0, limit).map((cell) => ({
      id: cellId(cell),
      title: cellTitle(cell),
      prompt: cellPrompt(cell, entries.length, malformed),
      area: 'restock-precheck-park',
      priority: 3,
      ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
    }));
  } catch {
    return [];
  }
}
