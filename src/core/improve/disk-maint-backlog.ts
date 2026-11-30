/**
 * Scheduled disk-maint run journals → self-improvement backlog items.
 *
 * `phm disk-maint schedule [--install] [--apply] [--worktrees]`
 * (src/cli/disk-maint.ts → diskMaintSchedule in
 * src/core/disk-maint/schedule.ts) installs two per-user units that
 * append the command's stdout AND stderr to journals under the user's
 * home:
 *
 *   - ~/.ashlr/logs/disk-maint.jsonl — the daily all-class run
 *     (`phm disk-maint --json`, launchd ai.ashlr.phm.disk-maint /
 *     systemd phm-disk-maint.{service,timer}); --apply only when the
 *     install chose it.
 *   - ~/.ashlr/logs/disk-maint-worktrees.jsonl — the every-30-minute
 *     worktree-only run (`phm disk-maint --json --only
 *     worktrees-runs,worktrees-jobs`, ai.ashlr.phm.disk-maint-worktrees
 *     / phm-disk-maint-worktrees.{service,timer}).
 *
 * Each completed run prints one pretty-printed disk-maint.v1 document
 * (cmdDiskMaint in src/cli/disk-maint.ts over planDiskMaint /
 * applyDiskMaint): generatedAt, apply, roots, freeGb,
 * diskguardReuseOnlyGb, jobsSource, per-class plans (candidates, bytes,
 * complete, and for the worktree classes scanned/reapable/protected
 * with reapReasons/protectReasons breakdowns), totals, the
 * reclaimAdvice verdict (nulled on applied runs), the protect-list
 * refused list, and on applied runs the per-class results with
 * freedBytes/failures/refusals plus totals.freedBytes/failures — the
 * run exits 1 when totals.failures is nonzero.
 *
 * Until now both journals had no reader at all: the reports' only
 * other surfaces are the units' own log files and `phm disk-maint
 * --json` run by hand — reports someone had to run and read. The
 * sibling disk-backlog fold covers host disk pressure itself and
 * disk-sweep-backlog covers the fleet sweep's own outcomes; this feed
 * covers the standing maintenance's own recorded verdicts — an apply
 * pass that keeps failing removals, a jobs ledger the worktree reaper
 * and artifact classifier can no longer read, worktrees kept on
 * evidence-unknown reasons run after run, and a reclaim shortlist the
 * writer itself reports cannot cover the gap to the 150 GB target.
 *
 * diskMaintBacklogItems carries both journals into discoverBacklog, so
 * `phm improve discover` and the scheduler's autoDiscover queue it
 * exactly like the sibling disk sources beside it.
 *
 * Four evidence axes, each anchored to the writer's own document
 * contract and the fleet's recurring-evidence bars:
 *   - apply-failures: an applied run's per-class results recording
 *     failures > 0 — the removal path (unlink, gzip-verify, git
 *     worktree remove) keeps failing on real candidates, and the run
 *     exits 1. Cell per (unit, class).
 *   - jobs-source: runs whose jobsSource reads 'missing' or
 *     'degraded' — the jobs ledger the worktree outcomes and
 *     completed-artifact evidence fold through. 'missing'/'degraded'
 *     means worktrees stay kept and job artifacts fall back to orphan
 *     ages, so disk fills while the sweep reports healthy scans.
 *     Cell per (unit, source).
 *   - protect-unknown: worktree-class protectReasons carrying the
 *     evidence-unavailable family — 'activity-unknown' (the
 *     process/queue reads failed so every tree reads unverifiable),
 *     'state-unknown'/'pr-state-unknown' (no ledger verdict or
 *     published-PR outcome), 'git-unknown' (the unpushed check
 *     failed) and 'payload-unknown' (the payload scan failed or timed
 *     out). One bad evidence read protects every tree in the class,
 *     so the cell counts documents carrying the reason, never raw
 *     protect tallies. Cell per (unit, class, reason).
 *   - advice-insufficient: report-only runs whose reclaimAdvice
 *     verdict is 'insufficient' — the writer's own statement that the
 *     known archived-result shortlist cannot cover the gap to the
 *     150 GB review target. Applied runs null the advice and never
 *     join this axis. Cell per unit.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. Each journal is read once through readLedgerTail's
 *    bounded no-follow tail read (8 MiB — the worktrees unit fires 48×
 *    a day and candidate lists make documents larger than the daily
 *    unit's); documents are validated against the writer's logged
 *    shape — schema literal, parseable generatedAt, boolean apply,
 *    the closed jobsSource/class/action/status/advice vocabularies,
 *    non-negative finite byte figures and safe-integer counts.
 *    Malformed documents, off-contract rows and non-document lines
 *    count as coverage, never guessed; nothing is written and no
 *    process is inspected.
 *  - Document framing is unambiguous. The writer's
 *    JSON.stringify(doc, null, 2) puts the document's braces alone on
 *    column 0, so a column-0 `{` opens a document and a column-0 `}`
 *    closes it; a column-0 `{` inside one means the previous document
 *    was abandoned mid-write (abandonedDocs), an unterminated tail is
 *    a torn fragment (openTail, never a run), and lines outside
 *    documents are stderr noise (strayLines).
 *  - Documents DO carry generatedAt, so recurrence is measured in
 *    recorded time: a cell emits only at DISK_MAINT_MIN_DOCS adverse
 *    documents across DISK_MAINT_MIN_DAYS distinct UTC days inside
 *    the 7-day window anchored on the evaluation time — the fleet's
 *    RECURRING_FAILURES convention the sibling feeds apply. Runs
 *    outside the window, undated documents (rejected by the contract)
 *    and future-dated skew beyond the tolerance never count.
 *  - Missing or unreadable evidence yields no items for that journal.
 *    A missing file is the writer's normal state — both schedules are
 *    opt-in --install — and contributes nothing rather than an error;
 *    the other journal still folds independently.
 *  - Exact document replays count once: the same printed document
 *    appended twice (a retried unit) folds a single run.
 *  - The evidence carries no repository dimension — it describes this
 *    install's host and maintenance policy. Items therefore emit only
 *    when the backlog target's repository name is 'phantom', the same
 *    last-segment rule the sibling fleet-evidence sources apply.
 *  - Dedup is downstream. Each id embeds a stable hash of the cell
 *    identity (unit, axis, class/source/reason — never counts,
 *    bytes or timestamps), so a refresh re-derives the same id and
 *    appendUserBacklogItems adds only what is new; shifted tallies do
 *    not spawn twin items and a recovered axis stops emitting.
 *  - Every emitted prompt keeps the evidence framing: counts are
 *    quoted only as recorded, journal strings are scrubbed and capped
 *    before use, absolute paths stay out of the item (the journal
 *    paths and the policy file are named instead), and the brief
 *    names `phm disk-maint --json`, the journals and the sibling
 *    disk items — with the usual no-change escape when the newest
 *    runs recovered, the schedule was uninstalled or retimed, or the
 *    cause is owner-side or pinned ops machinery.
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { ALL_CLASSES } from '../disk-maint/plan.js';
import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { readLedgerTail } from '../router/outcomes.js';
import { scrubSecrets } from '../util/scrub.js';

/** Items one call may emit; cells are bounded by unit × axis × key. */
export const DISK_MAINT_MAX_ITEMS = 8;
const DISK_MAINT_ITEM_HARD_MAX = 25;
/**
 * Bounded tail per journal. The worktrees unit fires every 30 minutes
 * and candidate lists make documents larger than the daily unit's, so
 * 8 MiB covers the 7-day window's ~336 worktrees runs plus margin; a
 * contract-violating larger file still folds its newest documents
 * flagged as a lower bound.
 */
export const DISK_MAINT_TAIL_BYTES = 8 * 1024 * 1024;
/** Evidence window: seven days, the same convention the sibling feeds anchor on. */
export const DISK_MAINT_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
/** Future-skew allowance on generatedAt, same convention the sibling folds tolerate. */
const DISK_MAINT_FUTURE_SKEW_MS = 60_000;
/** Adverse documents a cell needs inside the window before it counts as recurring. */
export const DISK_MAINT_MIN_DOCS = 3;
/** Distinct UTC days those documents must span — recurring means recorded across days. */
export const DISK_MAINT_MIN_DAYS = 2;
/** The fleet's own repository label: disk-maint evidence is this install's machinery, never another target's. */
const FLEET_REPO_NAME = 'phantom';
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** Journal-recorded strings are unbounded text; flatten, scrub and cap before use. */
const FIELD_MAX = 160;

/** The writer's closed vocabularies (plan.ts / apply.ts / runs-parked-queue.ts Source). */
const CLASS_IDS = new Set<string>(ALL_CLASSES);
const SOURCE_STATES = new Set(['healthy', 'missing', 'degraded']);
const ACTION_VOCABULARY = new Set(['delete-file', 'compress-file', 'rotate-compress', 'delete-dir', 'worktree-remove']);
const APPLY_STATUS_VOCABULARY = new Set(['done', 'refused', 'failed']);
const ADVICE_STATUS_VOCABULARY = new Set(['above-target', 'insufficient', 'review', 'unknown']);
const WORKTREE_CLASS_IDS = new Set(['worktrees-runs', 'worktrees-jobs']);
/**
 * protectReasons that record an evidence read failing, never a deliberate
 * hold: 'activity-unknown' (process/queue reads failed), 'state-unknown' /
 * 'pr-state-unknown' (no ledger verdict or published-PR outcome),
 * 'git-unknown' (the unpushed check failed) and 'payload-unknown' (the
 * payload scan failed or timed out). Legitimate holds — 'protected',
 * 'kept', 'live-process', 'queued', 'active-lease', 'too-new', 'budget',
 * 'unpushed-commits', 'pr-open', 'supervisor-review', 'excluded',
 * 'protected-path', 'protected-payload' — never join this set.
 */
const UNKNOWN_PROTECT_REASONS = new Set([
  'activity-unknown', 'git-unknown', 'payload-unknown', 'state-unknown', 'pr-state-unknown',
]);

/** The two scheduled units and the journals they append. */
const UNITS = [
  {
    key: 'daily',
    file: 'disk-maint.jsonl',
    schedule: 'ai.ashlr.phm.disk-maint / phm-disk-maint.{service,timer}',
    command: '`phm disk-maint [--apply] --json`',
  },
  {
    key: 'worktrees',
    file: 'disk-maint-worktrees.jsonl',
    schedule: 'ai.ashlr.phm.disk-maint-worktrees / phm-disk-maint-worktrees.{service,timer}',
    command: '`phm disk-maint [--apply] --json --only worktrees-runs,worktrees-jobs`',
  },
] as const;
/** The two scheduled units' keys — exported so the pure fold's signature stays declarable. */
export type DiskMaintUnitKey = (typeof UNITS)[number]['key'];

export interface DiskMaintItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Home the journals resolve under (default: os.homedir()); the units write <home>/.ashlr/logs/. */
  homeDir?: string;
  /** Daily-unit journal path override (default: <homeDir>/.ashlr/logs/disk-maint.jsonl). */
  journalPath?: string;
  /** Worktrees-unit journal path override (default: <homeDir>/.ashlr/logs/disk-maint-worktrees.jsonl). */
  worktreesJournalPath?: string;
  /** Most items one call emits (default DISK_MAINT_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Evidence window in ms (default DISK_MAINT_WINDOW_MS). */
  windowMs?: number;
  /** Clock anchoring the window (default: now). */
  now?: Date;
}

/** One validated worktree-count block inside a class plan (kept for prompt context). */
export interface DiskMaintClassScan {
  id: string;
  enabled: boolean;
  gated: boolean;
  complete: boolean;
  /** Candidate rows the class recorded — a count only; rows are never retained. */
  candidates: number;
  bytes: number;
  scanned: number | null;
  reapable: number | null;
  protected: number | null;
  /** The class's protectReasons tally as recorded (worktree classes only). */
  protectReasons: Record<string, number>;
}

/** One validated applied-run class result: the removal path's own tallies. */
export interface DiskMaintApplyClass {
  id: string;
  failures: number;
  refusals: number;
  freedBytes: number;
}

/** One validated disk-maint.v1 document: a completed scheduled run's report. */
export interface DiskMaintRunDoc {
  /** Epoch ms of the run's generatedAt. */
  atMs: number;
  apply: boolean;
  freeGb: number | null;
  diskguardReuseOnlyGb: number;
  jobsSource: string;
  classes: DiskMaintClassScan[];
  totals: { candidates: number; bytes: number; complete: boolean; freedBytes: number | null; failures: number | null };
  /** reclaimAdvice.status when the document carries the advice block (report-only runs); null otherwise. */
  adviceStatus: string | null;
  adviceNeededBytes: number | null;
  adviceCandidateBytes: number | null;
  adviceShortfallBytes: number | null;
  /** Per-class applied results; null on report-only runs. */
  applyClasses: DiskMaintApplyClass[] | null;
  /** Top-level refused evidence count (protect-list refusals during the scan). */
  refusedCount: number;
}

/** Journal coverage the prompts state: what the bounded read and document parse actually saw. */
export interface DiskMaintCoverage {
  invalidDocs: number;
  abandonedDocs: number;
  openTail: boolean;
  strayLines: number;
  /** True when the bounded tail cut older bytes: counts are a lower bound. */
  truncated: boolean;
  /** The ledger read's own state when it was not 'read'. */
  sourceState: string;
  /** Exact document replays dropped by the (unit, text) dedupe. */
  replayedDocs: number;
}

/** One recurring adverse cell: the fold's measured unit of work. */
export interface DiskMaintCell {
  unit: DiskMaintUnitKey;
  axis: 'apply-failures' | 'jobs-source' | 'protect-unknown' | 'advice-insufficient';
  /** Class id, source state or protect reason the cell keys on; '' for unit-wide axes. */
  key: string;
  /** Adverse documents counted inside the window. */
  docs: number;
  /** Distinct UTC days those documents fall on. */
  days: Set<string>;
  /** ISO bounds of the cell's newest/oldest adverse documents; null when none parsed (never — contract requires parseable generatedAt). */
  firstSeen: string | null;
  lastSeen: string | null;
  /** Axis tallies quoted as recorded. */
  failureItems: number;
  protects: number;
  newestScanned: number | null;
  newestReapable: number | null;
  newestProtected: number | null;
  newestProtectReasons: Record<string, number>;
  newestFreeGb: number | null;
  newestJobsSource: string | null;
  newestAdviceNeededBytes: number | null;
  newestAdviceCandidateBytes: number | null;
  newestAdviceShortfallBytes: number | null;
  /** Applied vs report-only documents seen in the window for context. */
  appliedDocs: number;
  reportOnlyDocs: number;
  windowDocs: number;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** A non-negative finite number, the shape every recorded byte/GB figure takes. */
function nonNegative(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

/** A non-negative safe integer, the shape every recorded count takes. */
function nonNegativeInt(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

/** A bounded non-empty string, scrubbed, printable-only, flattened and capped — journal text is untrusted. */
function fieldText(value: unknown, max = FIELD_MAX): string {
  if (typeof value !== 'string') return '';
  return scrubSecrets(value).replace(/[^\x20-\x7E]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

/** Count map validation: string keys to non-negative safe integers, bounded like the writer's reason vocabulary. */
function reasonCounts(value: unknown): Record<string, number> | null {
  if (!isRecord(value)) return null;
  const out: Record<string, number> = {};
  let keys = 0;
  for (const [key, count] of Object.entries(value)) {
    if (keys >= 64 || key.length > 64 || !nonNegativeInt(count)) return null;
    out[key] = count;
    keys += 1;
  }
  return out;
}

/** Optional count field: an absent key reads null; a present-but-invalid value reads undefined so the caller rejects the document. */
function optCount(value: unknown): number | null | undefined {
  if (value === undefined) return null;
  return nonNegativeInt(value) ? value : undefined;
}

/** Optional byte figure: an absent key or explicit null reads null; a present-but-invalid value reads undefined so the caller rejects the document. */
function optBytes(value: unknown): number | null | undefined {
  if (value === null || value === undefined) return null;
  return nonNegative(value) ? value : undefined;
}

/**
 * Pure: validate one parsed disk-maint.v1 document against the shape
 * cmdDiskMaint prints — the plan fields plus the apply overlay. Anything
 * else is not a journal document. Candidates and per-path results are
 * shape-checked but never retained: the fold uses counts and tallies only.
 */
export function parseDiskMaintDoc(value: unknown): DiskMaintRunDoc | null {
  if (!isRecord(value)) return null;
  if (value['schema'] !== 'disk-maint.v1') return null;
  if (!isRecord(value['roots'])) return null;
  const generatedAt = value['generatedAt'];
  const atMs = typeof generatedAt === 'string' ? Date.parse(generatedAt) : NaN;
  if (!Number.isFinite(atMs)) return null;
  const apply = value['apply'];
  if (typeof apply !== 'boolean') return null;
  const rawFreeGb = value['freeGb'];
  let freeGb: number | null = null;
  if (rawFreeGb !== null) {
    if (!nonNegative(rawFreeGb)) return null;
    freeGb = rawFreeGb;
  }
  const diskguardReuseOnlyGb = value['diskguardReuseOnlyGb'];
  if (!nonNegative(diskguardReuseOnlyGb)) return null;
  const jobsSource = value['jobsSource'];
  if (typeof jobsSource !== 'string' || !SOURCE_STATES.has(jobsSource)) return null;
  const rawClasses = value['classes'];
  if (!Array.isArray(rawClasses) || rawClasses.length > 64) return null;
  const classes: DiskMaintClassScan[] = [];
  for (const raw of rawClasses) {
    if (!isRecord(raw)) return null;
    const id = raw['id'];
    if (typeof id !== 'string' || !CLASS_IDS.has(id)) return null;
    const gated = raw['gated'];
    const enabled = raw['enabled'];
    const complete = raw['complete'];
    if (typeof gated !== 'boolean' || typeof enabled !== 'boolean' || typeof complete !== 'boolean') return null;
    const rawCandidates = raw['candidates'];
    if (!Array.isArray(rawCandidates) || rawCandidates.length > 100_000) return null;
    for (const candidate of rawCandidates) {
      if (!isRecord(candidate) || typeof candidate['path'] !== 'string'
        || typeof candidate['action'] !== 'string' || !ACTION_VOCABULARY.has(candidate['action'])
        || !nonNegative(candidate['bytes']) || typeof candidate['reason'] !== 'string'
        || (candidate['ageDays'] !== null && !nonNegative(candidate['ageDays']))
        || (candidate['mtimeMs'] !== null && !nonNegative(candidate['mtimeMs']))) return null;
    }
    const bytes = raw['bytes'];
    if (!nonNegative(bytes)) return null;
    const scanned = optCount(raw['scanned']);
    const reapable = optCount(raw['reapable']);
    const protectedCount = optCount(raw['protected']);
    if (scanned === undefined || reapable === undefined || protectedCount === undefined) return null;
    const protectReasons = raw['protectReasons'] === undefined ? {} : reasonCounts(raw['protectReasons']);
    if (protectReasons === null) return null;
    if (raw['reapReasons'] !== undefined && reasonCounts(raw['reapReasons']) === null) return null;
    if (raw['note'] !== undefined && typeof raw['note'] !== 'string') return null;
    if (raw['prefixes'] !== undefined && !isRecord(raw['prefixes'])) return null;
    classes.push({
      id,
      enabled,
      gated,
      complete,
      candidates: rawCandidates.length,
      bytes,
      scanned,
      reapable,
      protected: protectedCount,
      protectReasons,
    });
  }
  const rawTotals = value['totals'];
  if (!isRecord(rawTotals)) return null;
  const candidatesTotal = rawTotals['candidates'];
  const bytesTotal = rawTotals['bytes'];
  const completeTotal = rawTotals['complete'];
  if (!nonNegativeInt(candidatesTotal) || !nonNegative(bytesTotal) || typeof completeTotal !== 'boolean') return null;
  let totalsFreedBytes: number | null = null;
  let totalsFailures: number | null = null;
  if (apply) {
    const freed = rawTotals['freedBytes'];
    const failed = rawTotals['failures'];
    if (!nonNegative(freed) || !nonNegativeInt(failed)) return null;
    totalsFreedBytes = freed;
    totalsFailures = failed;
  }
  const rawAdvice = value['reclaimAdvice'];
  let adviceStatus: string | null = null;
  let adviceNeededBytes: number | null = null;
  let adviceCandidateBytes: number | null = null;
  let adviceShortfallBytes: number | null = null;
  if (rawAdvice !== null && rawAdvice !== undefined) {
    if (!isRecord(rawAdvice)
      || rawAdvice['scope'] !== 'listed-job-artifacts'
      || rawAdvice['basis'] !== 'pre-apply-logical-bytes'
      || rawAdvice['targetFreeGb'] !== 150
      || typeof rawAdvice['message'] !== 'string') return null;
    const status = rawAdvice['status'];
    if (typeof status !== 'string' || !ADVICE_STATUS_VOCABULARY.has(status)) return null;
    const needed = optBytes(rawAdvice['neededBytes']);
    const candidate = optBytes(rawAdvice['candidateBytes']);
    const shortfall = optBytes(rawAdvice['estimatedShortfallBytes']);
    if (needed === undefined || candidate === undefined || shortfall === undefined) return null;
    adviceStatus = status;
    adviceNeededBytes = needed;
    adviceCandidateBytes = candidate;
    adviceShortfallBytes = shortfall;
  }
  const rawRefused = value['refused'];
  if (!Array.isArray(rawRefused) || rawRefused.length > 100_000) return null;
  for (const entry of rawRefused) {
    if (!isRecord(entry) || typeof entry['path'] !== 'string' || typeof entry['reason'] !== 'string') return null;
  }
  let applyClasses: DiskMaintApplyClass[] | null = null;
  if (apply) {
    const rawResults = value['results'];
    if (!Array.isArray(rawResults)) return null;
    applyClasses = [];
    for (const raw of rawResults) {
      if (!isRecord(raw)) return null;
      const id = raw['id'];
      if (typeof id !== 'string' || !CLASS_IDS.has(id)) return null;
      const classFailures = raw['failures'];
      const refusals = raw['refusals'];
      const classFreed = raw['freedBytes'];
      if (!nonNegativeInt(classFailures) || !nonNegativeInt(refusals) || !nonNegative(classFreed)) return null;
      const rawItems = raw['results'];
      if (!Array.isArray(rawItems)) return null;
      for (const item of rawItems) {
        if (!isRecord(item) || typeof item['path'] !== 'string'
          || typeof item['action'] !== 'string' || !ACTION_VOCABULARY.has(item['action'])
          || typeof item['status'] !== 'string' || !APPLY_STATUS_VOCABULARY.has(item['status'])
          || !nonNegative(item['freedBytes'])) return null;
        if (item['detail'] !== undefined && typeof item['detail'] !== 'string') return null;
      }
      applyClasses.push({ id, failures: classFailures, refusals, freedBytes: classFreed });
    }
  } else if (value['results'] !== undefined) return null;
  return {
    atMs,
    apply,
    freeGb,
    diskguardReuseOnlyGb,
    jobsSource,
    classes,
    totals: {
      candidates: candidatesTotal,
      bytes: bytesTotal,
      complete: completeTotal,
      freedBytes: totalsFreedBytes,
      failures: totalsFailures,
    },
    adviceStatus,
    adviceNeededBytes,
    adviceCandidateBytes,
    adviceShortfallBytes,
    applyClasses,
    refusedCount: rawRefused.length,
  };
}

const utcDayOf = (atMs: number): string => new Date(atMs).toISOString().slice(0, 10);

/**
 * Pure: parse one journal's text into validated run documents plus
 * coverage. Documents are delimited by column-0 braces — the writer's
 * JSON.stringify(doc, null, 2) framing — so a column-0 `{` opens a
 * document and a column-0 `}` closes it; a column-0 `{` inside an open
 * document abandons it (abandonedDocs), an unterminated tail fragment
 * is openTail, and non-empty lines outside documents are strayLines.
 * Closed documents that fail the contract count as invalidDocs —
 * never guessed. `seen` carries exact-document replay dedupe across
 * the whole read: the writer appends one document per run, so an
 * identical document text is a replay, never a second run.
 */
export function parseDiskMaintJournal(
  text: string,
  seen?: Set<string>,
): { docs: DiskMaintRunDoc[]; coverage: Omit<DiskMaintCoverage, 'truncated' | 'sourceState'> } {
  const docs: DiskMaintRunDoc[] = [];
  let invalidDocs = 0;
  let abandonedDocs = 0;
  let strayLines = 0;
  let openTail = false;
  let replayedDocs = 0;
  let buffer: string[] | null = null;
  const localSeen = seen ?? new Set<string>();
  for (const line of text.split('\n')) {
    if (buffer === null) {
      if (line === '{') buffer = [line];
      else if (line.trim() !== '') strayLines += 1;
      continue;
    }
    if (line === '{') {
      // A column-0 `{` can only be a new document: the previous one was
      // abandoned mid-write (torn write or a stray stderr brace line).
      abandonedDocs += 1;
      buffer = [line];
      continue;
    }
    buffer.push(line);
    if (line !== '}') continue;
    const docText = buffer.join('\n');
    buffer = null;
    const fingerprint = createHash('sha256').update(docText).digest('hex');
    if (localSeen.has(fingerprint)) { replayedDocs += 1; continue; }
    localSeen.add(fingerprint);
    let value: unknown;
    try {
      value = JSON.parse(docText);
    } catch {
      invalidDocs += 1;
      continue;
    }
    const doc = parseDiskMaintDoc(value);
    if (doc === null) { invalidDocs += 1; continue; }
    docs.push(doc);
  }
  if (buffer !== null) openTail = true;
  return { docs, coverage: { invalidDocs, abandonedDocs, openTail, strayLines, replayedDocs } };
}

/**
 * Pure: fold validated documents into recurring adverse cells. Window
 * membership is judged on generatedAt inside the window plus the
 * future-skew tolerance; cells keep every unit — the items layer
 * applies the recurring bars. Per-unit run tallies (window docs,
 * applied vs report-only) ride on each cell for prompt context.
 */
export function foldDiskMaintEvidence(
  docs: readonly { unit: DiskMaintUnitKey; doc: DiskMaintRunDoc }[],
  opts: { nowMs: number; windowMs?: number },
): DiskMaintCell[] {
  const windowMs = opts.windowMs ?? DISK_MAINT_WINDOW_MS;
  const windowStart = opts.nowMs - windowMs;
  const windowEnd = opts.nowMs + DISK_MAINT_FUTURE_SKEW_MS;
  const cells = new Map<string, DiskMaintCell>();
  const unitStats = new Map<DiskMaintUnitKey, { windowDocs: number; appliedDocs: number; reportOnlyDocs: number }>();

  const cell = (unit: DiskMaintUnitKey, axis: DiskMaintCell['axis'], key: string): DiskMaintCell => {
    const mapKey = `${unit} ${axis} ${key}`;
    let entry = cells.get(mapKey);
    if (entry === undefined) {
      entry = {
        unit, axis, key, docs: 0, days: new Set(), firstSeen: null, lastSeen: null,
        failureItems: 0, protects: 0,
        newestScanned: null, newestReapable: null, newestProtected: null, newestProtectReasons: {},
        newestFreeGb: null, newestJobsSource: null,
        newestAdviceNeededBytes: null, newestAdviceCandidateBytes: null, newestAdviceShortfallBytes: null,
        appliedDocs: 0, reportOnlyDocs: 0, windowDocs: 0,
      };
      cells.set(mapKey, entry);
    }
    return entry;
  };
  const stats = (unit: DiskMaintUnitKey) => {
    let entry = unitStats.get(unit);
    if (entry === undefined) {
      entry = { windowDocs: 0, appliedDocs: 0, reportOnlyDocs: 0 };
      unitStats.set(unit, entry);
    }
    return entry;
  };
  /**
   * Count one adverse document on the cell: tallies accumulate on every
   * document, while the newest-* context fields refresh only when this
   * document is the cell's newest by generatedAt — ISO-8601 UTC strings
   * sort chronologically, and the journal is append-ordered but tests
   * and torn tails need not be.
   */
  const note = (entry: DiskMaintCell, doc: DiskMaintRunDoc, tally: () => void, context?: () => void) => {
    const iso = new Date(doc.atMs).toISOString();
    const isNewest = entry.lastSeen === null || iso >= entry.lastSeen;
    tally();
    entry.docs += 1;
    entry.days.add(utcDayOf(doc.atMs));
    entry.firstSeen = entry.firstSeen === null ? iso : (iso < entry.firstSeen ? iso : entry.firstSeen);
    entry.lastSeen = entry.lastSeen === null ? iso : (iso > entry.lastSeen ? iso : entry.lastSeen);
    if (isNewest) context?.();
  };
  const baseContext = (entry: DiskMaintCell, doc: DiskMaintRunDoc) => {
    entry.newestFreeGb = doc.freeGb;
    entry.newestJobsSource = doc.jobsSource;
  };

  for (const { unit, doc } of docs) {
    if (doc.atMs < windowStart || doc.atMs > windowEnd) continue;
    const runStats = stats(unit);
    runStats.windowDocs += 1;
    if (doc.apply) runStats.appliedDocs += 1; else runStats.reportOnlyDocs += 1;

    // Axis: apply failures — an applied run's per-class removal tallies.
    if (doc.apply && doc.totals.failures !== null && doc.totals.failures > 0) {
      let attributed = false;
      for (const result of doc.applyClasses ?? []) {
        if (result.failures <= 0) continue;
        attributed = true;
        const entry = cell(unit, 'apply-failures', result.id);
        note(entry, doc, () => { entry.failureItems += result.failures; }, () => baseContext(entry, doc));
      }
      if (!attributed) {
        const entry = cell(unit, 'apply-failures', 'run');
        note(entry, doc, () => { entry.failureItems += doc.totals.failures ?? 0; }, () => baseContext(entry, doc));
      }
    }

    // Axis: jobs source — the evidence spine the worktree outcomes and
    // completed-artifact classification fold through.
    if (doc.jobsSource !== 'healthy') {
      const entry = cell(unit, 'jobs-source', doc.jobsSource);
      note(entry, doc, () => {}, () => baseContext(entry, doc));
    }

    // Axis: protect-unknown — worktree classes keeping trees on
    // evidence-unavailable reasons. One bad evidence read protects the
    // whole class, so the cell counts documents, not raw protects.
    for (const scan of doc.classes) {
      if (!WORKTREE_CLASS_IDS.has(scan.id)) continue;
      for (const [reason, count] of Object.entries(scan.protectReasons)) {
        if (!UNKNOWN_PROTECT_REASONS.has(reason) || count <= 0) continue;
        const entry = cell(unit, 'protect-unknown', `${scan.id} ${reason}`);
        note(entry, doc, () => { entry.protects += count; }, () => {
          entry.newestScanned = scan.scanned;
          entry.newestReapable = scan.reapable;
          entry.newestProtected = scan.protected;
          entry.newestProtectReasons = { ...scan.protectReasons };
          baseContext(entry, doc);
        });
      }
    }

    // Axis: advice-insufficient — the writer's own verdict that the
    // known archived-result shortlist cannot cover the gap to target.
    if (!doc.apply && doc.adviceStatus === 'insufficient') {
      const entry = cell(unit, 'advice-insufficient', 'shortlist');
      note(entry, doc, () => {}, () => {
        entry.newestAdviceNeededBytes = doc.adviceNeededBytes;
        entry.newestAdviceCandidateBytes = doc.adviceCandidateBytes;
        entry.newestAdviceShortfallBytes = doc.adviceShortfallBytes;
        entry.newestFreeGb = doc.freeGb;
      });
    }
  }

  // Stamp per-unit run context onto every cell of that unit.
  for (const entry of cells.values()) {
    const runStats = unitStats.get(entry.unit);
    if (runStats === undefined) continue;
    entry.windowDocs = runStats.windowDocs;
    entry.appliedDocs = runStats.appliedDocs;
    entry.reportOnlyDocs = runStats.reportOnlyDocs;
  }
  return [...cells.values()].sort((a, b) =>
    b.docs - a.docs || a.unit.localeCompare(b.unit) || a.axis.localeCompare(b.axis) || a.key.localeCompare(b.key));
}

/** The repository name both vocabularies record: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

/** Id-safe fragment: backlog ids admit [A-Za-z0-9._-] only and cap at 120 chars total. */
const idSafe = (value: string, cap: number): string =>
  value.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, cap) || 'unknown';

function unitMeta(unit: DiskMaintUnitKey) {
  return UNITS.find((u) => u.key === unit) ?? UNITS[0];
}

function coverageNote(coverage: DiskMaintCoverage, peerNote: string): string {
  const parts: string[] = [];
  if (coverage.invalidDocs > 0) parts.push(`${coverage.invalidDocs} document(s) failed the run contract and were not counted`);
  if (coverage.abandonedDocs > 0) parts.push(`${coverage.abandonedDocs} document(s) were abandoned mid-write`);
  if (coverage.openTail) parts.push('the tail ends inside an unterminated document');
  if (coverage.strayLines > 0) parts.push(`${coverage.strayLines} non-document line(s) between reports`);
  if (coverage.replayedDocs > 0) parts.push(`${coverage.replayedDocs} exact document replay(s) counted once`);
  if (coverage.truncated) parts.push('the bounded tail cut older documents, so counts are a lower bound');
  if (coverage.sourceState !== 'read') parts.push(`the journal read state was '${coverage.sourceState}'`);
  if (peerNote !== '') parts.push(peerNote);
  return parts.length === 0 ? '' : ` Journal coverage: ${parts.join('; ')}.`;
}

const EVIDENCE = 'The evidence is the two scheduled disk-maint journals under the user\'s home — ~/.ashlr/logs/disk-maint.jsonl (the daily all-class unit) and ~/.ashlr/logs/disk-maint-worktrees.jsonl (the every-30-minute worktree-only unit) — the stdout+stderr sinks diskMaintSchedule (src/core/disk-maint/schedule.ts) gives `phm disk-maint schedule --install` (launchd ai.ashlr.phm.disk-maint[-worktrees] / systemd phm-disk-maint[-worktrees].{service,timer}). Each completed run appends one pretty-printed disk-maint.v1 document (cmdDiskMaint in src/cli/disk-maint.ts over planDiskMaint/applyDiskMaint in src/core/disk-maint/): generatedAt, apply, freeGb, diskguardReuseOnlyGb, jobsSource, per-class candidate/byte/complete tallies plus the worktree classes\' scanned/reapable/protected and reapReasons/protectReasons breakdowns, totals, the reclaimAdvice verdict (nulled on applied runs), the protect-list refused list, and on applied runs the per-class results with freedBytes/failures/refusals — a run exits 1 when totals.failures is nonzero. Until now both journals\' only surface was the log files themselves — `phm disk-maint --json` prints the same report live; the sibling disk-backlog items carry the host-pressure context and disk-sweep-backlog the fleet sweep\'s own outcomes.';

const NO_CHANGE = 'If the newest journaled runs recovered — failures stopped, jobsSource reads healthy, protects moved to legitimate hold reasons, the advice verdict left \'insufficient\' — the streak was a bounded burst the later runs repaired, the schedule was uninstalled or retimed, the host\'s disk pressure eased on its own, or the cause is owner-side or pinned ops machinery (the installed units, host resources, credentials, the Security-reviewed files under contrib/mac and ~/.ashlr-runs/bin) — report no-change and name the evidence.';

/** freeGb is already GB-denominated by the writer (bytesToGb); byte figures need the conversion. */
function gb(value: number | null): string {
  return value === null ? 'unknown' : `${value.toFixed(1)} GB`;
}

function gbBytes(value: number | null): string {
  return value === null ? 'unknown' : `${(value / 1e9).toFixed(1)} GB`;
}

function promptFor(cell: DiskMaintCell, coverage: DiskMaintCoverage, peerNote: string): string {
  const meta = unitMeta(cell.unit);
  const context = `Recorded inside the 7-day window: ${cell.windowDocs} valid run document(s) — ${cell.appliedDocs} applied, ${cell.reportOnlyDocs} report-only; this streak's adverse records span ${cell.firstSeen ?? 'unknown'} → ${cell.lastSeen ?? 'unknown'}.`;
  const cover = coverageNote(coverage, peerNote);
  switch (cell.axis) {
    case 'apply-failures': {
      const cls = cell.key === 'run' ? 'the run as a whole' : `class '${cell.key}'`;
      return [
        `Phantom's scheduled disk maintenance keeps failing removals — ${cell.docs} applied run document(s) across ${cell.days.size} distinct day(s) recorded failures on ${cls}, the self-improvement work this backlog exists for.`,
        '',
        `Each applied document is one completed \`${meta.command}\` run whose per-class results recorded ${cell.failureItems} failed item(s) in total; the writer exits 1 on any failure. Newest recorded free space: ${gb(cell.newestFreeGb)}; jobsSource '${cell.newestJobsSource ?? 'unknown'}'.${context}${cover}`,
        '',
        EVIDENCE,
        '',
        `Find why ${cls} keeps failing inside applyDiskMaint (src/core/disk-maint/apply.ts): the per-path results carry a status and detail per candidate — 'failed' rows name the operation (unlink, gzip-verify, rename, git worktree remove) and its error. Read the newest journaled documents' results blocks for the recurring detail, reproduce with \`phm disk-maint --json --only ${cell.key === 'run' ? '<class>' : cell.key} --apply\` on a scratch root if needed, and fix the removal path — permissions, the verified-gzip pipeline, the worktree-remove runner or the safety re-check — in this repository. If the failures are pinned ops machinery, host filesystem state or an owner-side cause — report no-change and name the evidence. ${NO_CHANGE}`,
      ].join('\n');
    }
    case 'jobs-source': {
      return [
        `Phantom's scheduled disk maintenance keeps running with a '${cell.key}' jobs ledger — ${cell.docs} run document(s) across ${cell.days.size} distinct day(s) recorded jobsSource '${cell.key}' instead of 'healthy', the self-improvement work this backlog exists for.`,
        '',
        `The jobs ledger is the evidence spine both worktree outcomes and completed-artifact classification fold through: the writer itself warns that a non-healthy source leaves worktrees kept and job artifacts falling back to orphan ages, so scans report healthy while nothing proves safe to reclaim. Newest recorded free space: ${gb(cell.newestFreeGb)}.${context}${cover}`,
        '',
        EVIDENCE,
        '',
        `Find why the jobs ledger reads '${cell.key}' inside the scheduled runs: planDiskMaint (src/core/disk-maint/plan.ts) reads it through readSource with DISK_MAX_JOBS_BYTES — 'missing' means the file was not there, 'degraded' means the bounded read failed or the ledger outgrew the cap. Check whether metrics/jobs.jsonl moved, rotated or outgrew the bound on the host, whether the runs directory the unit resolves differs from the fleet's, and whether sibling readers (the fleet's own outcome folds) see the same state — \`phm fleet job-latency --json\` reads the same ledger. Fix what lives in this repository — the read bound, the path resolution or the degraded-state handling; if the ledger itself is host-side state — report no-change and name the evidence. ${NO_CHANGE}`,
      ].join('\n');
    }
    case 'protect-unknown': {
      const [classId, ...reasonParts] = cell.key.split(' ');
      const reason = reasonParts.join(' ');
      const reasons = Object.entries(cell.newestProtectReasons)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 6)
        .map(([name, count]) => `${fieldText(name, 64)}=${count}`)
        .join(', ');
      return [
        `Phantom's scheduled disk maintenance keeps protecting worktrees on '${reason}' evidence — ${cell.docs} run document(s) across ${cell.days.size} distinct day(s) recorded the reason in class '${classId}'s protectReasons, the self-improvement work this backlog exists for.`,
        '',
        `One failed evidence read protects the whole class — 'activity-unknown' means the process/queue reads failed, 'state-unknown'/'pr-state-unknown' mean no ledger verdict or published-PR outcome resolved, 'git-unknown' means the unpushed check failed, 'payload-unknown' means the payload scan failed or timed out — so ${cell.protects} recorded protect(s) across the streak may be one broken read repeated, never ${cell.protects} independent trees. Newest recorded class tallies: scanned ${cell.newestScanned ?? 'unknown'}, reapable ${cell.newestReapable ?? 'unknown'}, protected ${cell.newestProtected ?? 'unknown'}; newest protectReasons {${reasons || 'none'}}; free space ${gb(cell.newestFreeGb)}; jobsSource '${cell.newestJobsSource ?? 'unknown'}'.${context}${cover}`,
        '',
        EVIDENCE,
        '',
        `Find which evidence read keeps failing for '${reason}': worktreeHold/worktreeActivity (process listing, ready.tsv, keep.txt), worktreeOutcomes (the jobs-ledger fold), worktreeHasUnpushed (the git rev-list check) or worktreePayloadHold (the payload scan and its deadline) in src/core/disk-maint/worktrees.ts and plan.ts. Check whether the failure is one systemic read — ps/lsof unavailable in the unit's environment, a degraded ready.tsv, an unreadable jobs ledger — or genuinely orphaned trees the ledger never recorded; the sibling jobs-source item fires on the same journal when the ledger itself is the broken input. Fix what lives in this repository — the read, its fallback or its bound; if the cause is host state or pinned ops machinery — report no-change and name the evidence. ${NO_CHANGE}`,
      ].join('\n');
    }
    case 'advice-insufficient':
    default: {
      return [
        `Phantom's scheduled disk maintenance keeps reporting its reclaim shortlist cannot cover the gap — ${cell.docs} report-only run document(s) across ${cell.days.size} distinct day(s) recorded reclaimAdvice 'insufficient', the self-improvement work this backlog exists for.`,
        '',
        `The writer's own verdict: the known archived job-result candidates cannot cover the gap to the 150 GB review target — newest recorded needed ${gbBytes(cell.newestAdviceNeededBytes)}, listed candidates ${gbBytes(cell.newestAdviceCandidateBytes)}, estimated shortfall ${gbBytes(cell.newestAdviceShortfallBytes)}; free space ${gb(cell.newestFreeGb)}.${context}${cover}`,
        '',
        EVIDENCE,
        '',
        `Find why the maintenance shortlist structurally cannot keep up: reclaimAdvice (src/core/disk-maint/plan.ts) measures only the job-artifacts class's completed-job archived results against freeGb — check whether the class's candidates stay near zero because completed-artifact evidence is missing (jobsSource degraded — the sibling jobs-source item fires on the same journal), whether the growth source is outside every reclaim class (logs, sessions, caches the policy ages out too slowly), or whether the 150 GB target is simply beyond what rebuildable reclaim can promise on this host. Fix what lives in this repository — a reclaim class, an age bound, the advice basis or the target; if the pressure is owner-side or pinned ops machinery — report no-change and name the evidence. ${NO_CHANGE}`,
      ].join('\n');
    }
  }
}

function diskMaintItem(cell: DiskMaintCell, coverage: DiskMaintCoverage, peerNote: string, repo: string): CloudBacklogItem {
  const meta = unitMeta(cell.unit);
  const axisId = { 'apply-failures': 'apply-failed', 'jobs-source': 'jobs-source', 'protect-unknown': 'protect-unknown', 'advice-insufficient': 'advice-insufficient' }[cell.axis];
  const hash = createHash('sha256')
    .update(`disk-maint:${repo.trim().toLowerCase()}:${cell.unit}:${cell.axis}:${cell.key}`)
    .digest('hex').slice(0, 16);
  const id = `disk-maint-${axisId}-${meta.key}-${idSafe(cell.key, 40)}-${hash}`.slice(0, 120);
  const titles: Record<DiskMaintCell['axis'], string> = {
    'apply-failures': `Scheduled disk-maint apply keeps failing on '${cell.key === 'run' ? 'the run' : cell.key}'`,
    'jobs-source': `Scheduled disk-maint runs with '${cell.key}' jobs ledger`,
    'protect-unknown': `Scheduled disk-maint keeps '${cell.key.split(' ').slice(1).join(' ')}' worktree protects`,
    'advice-insufficient': 'Scheduled disk-maint reports reclaim advice \'insufficient\'',
  };
  return {
    id,
    title: titles[cell.axis].slice(0, MAX_TITLE_CHARS),
    prompt: promptFor(cell, coverage, peerNote),
    area: 'disk-pressure',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for the scheduled disk-maint journals' recurring adverse
 * evidence: apply failures, degraded jobs-source reads, evidence-unknown
 * worktree protects and 'insufficient' reclaim advice across the daily
 * and worktrees units. Total: any read or fold failure yields no items
 * rather than throwing into discovery.
 */
export async function diskMaintBacklogItems(opts: DiskMaintItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const home = opts.homeDir ?? homedir();
    const journalPaths: Record<DiskMaintUnitKey, string> = {
      daily: opts.journalPath ?? join(home, '.ashlr', 'logs', 'disk-maint.jsonl'),
      worktrees: opts.worktreesJournalPath ?? join(home, '.ashlr', 'logs', 'disk-maint-worktrees.jsonl'),
    };
    const nowMs = (opts.now ?? new Date()).getTime();
    const windowMs = opts.windowMs ?? DISK_MAINT_WINDOW_MS;

    const docs: { unit: DiskMaintUnitKey; doc: DiskMaintRunDoc }[] = [];
    const coverages = new Map<DiskMaintUnitKey, DiskMaintCoverage>();
    const peerNotes = new Map<DiskMaintUnitKey, string>();
    for (const unit of UNITS) {
      const read = await readLedgerTail(journalPaths[unit.key], DISK_MAINT_TAIL_BYTES);
      // A missing, non-file or unreadable journal is the writer's normal
      // state — both schedules are opt-in --install — and contributes
      // nothing rather than an error.
      if (read.state !== 'read') {
        coverages.set(unit.key, { invalidDocs: 0, abandonedDocs: 0, openTail: false, strayLines: 0, truncated: false, sourceState: read.state, replayedDocs: 0 });
        continue;
      }
      const parsed = parseDiskMaintJournal(read.text);
      for (const doc of parsed.docs) docs.push({ unit: unit.key, doc });
      coverages.set(unit.key, { ...parsed.coverage, truncated: read.truncated, sourceState: read.state });
    }
    // Peer note: an unreadable sibling journal is machinery evidence the
    // emitting unit's prompts should state; 'missing' is a normal install
    // state and stays silent.
    for (const unit of UNITS) {
      const notes: string[] = [];
      for (const other of UNITS) {
        if (other.key === unit.key) continue;
        const state = coverages.get(other.key)?.sourceState;
        if (state !== undefined && state !== 'read' && state !== 'missing') {
          notes.push(`the sibling ${other.file} journal read state was '${state}'`);
        }
      }
      peerNotes.set(unit.key, notes.join('; '));
    }

    const cells = foldDiskMaintEvidence(docs, { nowMs, windowMs });
    const emitting = cells.filter((cell) => cell.docs >= DISK_MAINT_MIN_DOCS && cell.days.size >= DISK_MAINT_MIN_DAYS);
    const items: CloudBacklogItem[] = [];
    for (const cell of emitting) {
      const coverage = coverages.get(cell.unit);
      if (coverage === undefined) continue;
      items.push(diskMaintItem(cell, coverage, peerNotes.get(cell.unit) ?? '', repo));
      if (items.length >= DISK_MAINT_MAX_ITEMS) break;
    }
    const limit = Math.max(1, Math.min(opts.limit ?? DISK_MAINT_MAX_ITEMS, DISK_MAINT_ITEM_HARD_MAX));
    return items.slice(0, limit);
  } catch {
    return [];
  }
}
