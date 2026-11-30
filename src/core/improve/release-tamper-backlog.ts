/**
 * Release tamper check journals → self-improvement backlog items.
 *
 * The ai.ashlr.release-tamper-check LaunchAgent runs
 * /usr/bin/python3 -I -B ~/.ashlr-runs/bin/release-tamper-check.py
 * (RELEASE-TAMPER-CHECK-1-rev4, GATES v3 pinned ops machinery agents
 * never edit) every 900 seconds plus on releases-dir WatchPaths
 * changes, ThrottleInterval 60. Each live run verifies every release
 * under ~/.local/share/ashlr/releases against its manifest — sha256
 * and size per file, unlisted/symlinked dist entries, current-release
 * references, and the install-time legacy baseline — then appends
 * exactly one verdict line to
 * <runs>/watch/release-tamper-check.launchd.log (the plist's shared
 * StandardOutPath/StandardErrorPath):
 *
 *   YYYY-MM-DD HH:MM:SS ok=<True|False> releases=<N> findings=<N>
 *
 * The stamp is local wall time with no zone token — the same shape
 * localTimestamp resolves for the sibling local-stamp journals, read
 * in this host's own timezone. ok=False means the run recorded
 * findings or failed fatally (releases-walk-failed,
 * current-release-missing, check-crashed, manifest-*, sha-mismatch,
 * size-mismatch, unlisted-file, symlink-in-dist, legacy-*, and the
 * rest of the writer's reason vocabulary). On any non-ok run — and on
 * rc=2 — the writer also appends one TAMPER line to
 * ~/.ashlr-runs/dispatch-events.log and atomically rewrites
 * <runs>/watch/release-tamper-status.json with the per-finding detail
 * (ok, checked_at, counts, findings capped at 200, failed_releases,
 * findings_truncated, hash_cache, mode). write_status runs immediately
 * before the verdict line prints, so a verdict stamped later than the
 * status file's checked_at means that run's status write failed.
 * Untimestamped stderr diagnostics ("status write failed:",
 * "event append failed:", "cache write failed:", "internal error:",
 * "refused:") share the log but cannot be windowed — they never count,
 * the same convention the sibling local-stamp folds apply. The
 * writer caps the log at 1 MiB with one .1 rotation; the seven-day
 * window needs a few tens of KiB.
 *
 * Until now nothing read either file: the verdict stream had no
 * reader anywhere in src/, the TAMPER dispatch-events lines are not
 * parsed by any fold, and the status JSON is a point-in-time
 * artifact — so a check that kept reporting tamper findings, or one
 * whose status writes kept failing while verdicts continued, looked
 * like quiet scheduled runs between the surviving ok lines.
 * releaseTamperBacklogItems folds the bounded journal tail plus the
 * status snapshot into discoverBacklog.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. The journal is read once through readLedgerTail's
 *    bounded no-follow tail and the status doc once through
 *    readSource's bounded whole-file read; nothing is written and no
 *    process, lock or network is touched. A missing, non-file or
 *    unreadable journal yields no items — unknown stays unknown,
 *    never a guessed tally — while a truncated tail still folds the
 *    retained rows with the prompts stating the counts as lower
 *    bounds.
 *  - Rows count only under the writer's contract: a parseable local
 *    'YYYY-MM-DD HH:MM:SS' stamp inside the window, ok exactly
 *    True/False, and non-negative safe-integer releases/findings
 *    counts. Timestamped lines outside the contract are counted
 *    malformed; untimestamped stderr noise is ignored, never
 *    evidence.
 *  - The journals describe this install's pinned release machinery
 *    and carry no repository column, so items emit only when the
 *    backlog target's repository name is the fleet's own.
 *  - Recurring means recorded across days: the check-failed cell
 *    emits only at RELEASE_TAMPER_MIN_FAILS ok=False verdicts across
 *    RELEASE_TAMPER_MIN_DAYS distinct UTC days inside the window —
 *    a one-off finding burst the later verdicts recovered from never
 *    queues a session. The status-stale cell emits on the same bars
 *    over either unusable-artifact verdicts or verdicts stamped past
 *    the recorded checked_at plus the write skew.
 *  - An absent, unreadable, oversized or non-contract status file is
 *    recorded evidence only alongside a live verdict stream — it
 *    cannot window or count on its own, and a status doc whose
 *    checked_at will not parse supplies no lag evidence (unknown
 *    stays unknown, never assumed stale).
 *  - Dedup is downstream: the item id hashes the cell kind — never
 *    counts, reasons or timestamps — so a refresh re-derives the same
 *    id while the condition persists and a recovered window simply
 *    stops re-adding.
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { localTimestamp, readSource } from '../fleet/runs-parked-queue.js';
import { readLedgerTail } from '../router/outcomes.js';
import { scrubSecrets } from '../util/scrub.js';

/** Items one call may emit; the two adverse cell kinds bound the cells. */
export const RELEASE_TAMPER_BACKLOG_MAX_ITEMS = 4;
const RELEASE_TAMPER_ITEM_HARD_MAX = 25;
/** Evidence window: the sibling fleet-evidence convention. */
export const RELEASE_TAMPER_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
/** Future-skew allowance on record timestamps, same convention the sibling folds tolerate. */
export const RELEASE_TAMPER_FUTURE_SKEW_MS = 60_000;
/** Adverse verdicts a cell needs inside the window before the count means recurring. */
export const RELEASE_TAMPER_MIN_FAILS = 3;
/** Distinct UTC days the adverse evidence must span — recurring means recorded across days. */
export const RELEASE_TAMPER_MIN_DAYS = 2;
/**
 * Lag allowance between a run's checked_at and its verdict stamp:
 * write_status and the verdict print are sub-second apart inside one
 * invocation, so a verdict stamped further past checked_at belongs to
 * a later run whose status write did not land.
 */
export const RELEASE_TAMPER_STATUS_LAG_MS = 5 * 60_000;
/**
 * Bounded tail of the launchd verdict log. The writer caps the file
 * at 1 MiB with one .1 rotation and a run appends one ~60-byte line,
 * so 4 MiB always covers the whole live file; prompts still state any
 * truncation as a lower bound.
 */
const RELEASE_TAMPER_TAIL_BYTES = 4 * 1024 * 1024;
/**
 * Bounded whole-file read of the status doc. findings is capped at
 * 200 entries by the writer, keeping the document far under 1 MiB;
 * readSource reports oversized or unreadable files as degraded.
 */
const RELEASE_TAMPER_STATUS_MAX_BYTES = 1024 * 1024;
/** Journal path under the runs dir: the launchd job's shared stdout/stderr log. */
export const RELEASE_TAMPER_LOG_RELATIVE = 'watch/release-tamper-check.launchd.log';
/** Status snapshot path under the runs dir: the writer's atomic per-run detail doc. */
export const RELEASE_TAMPER_STATUS_RELATIVE = 'watch/release-tamper-status.json';
/** The fleet's own repository label: release-tamper evidence is this install's machinery, never another target's. */
const FLEET_REPO_NAME = 'phantom';
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** Journal-recorded strings are unbounded text; flatten, scrub and cap before use. */
const FIELD_MAX = 160;
/** Distinct sample verdicts quoted inside one prompt before the rest is summarized. */
const PROMPT_SAMPLES_MAX = 4;
/** Distinct finding reason tokens quoted inside one prompt before the rest is summarized. */
const REASONS_MAX = 8;
/** Failed release ids quoted inside one prompt before the rest is summarized. */
const FAILED_IDS_MAX = 3;
/** Defensive cap on findings scanned for the reason histogram. */
const MAX_STATUS_FINDINGS = 500;

export interface ReleaseTamperItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Runs dir holding watch/release-tamper-check.launchd.log and watch/release-tamper-status.json; $ASHLR_RUNS_DIR wins when set, else ~/.ashlr-runs. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Journal override (default: <runsDir>/watch/release-tamper-check.launchd.log). */
  journalPath?: string;
  /** Status doc override (default: <runsDir>/watch/release-tamper-status.json). */
  statusPath?: string;
  /** Most items one call emits (default RELEASE_TAMPER_BACKLOG_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Evidence window in ms (default RELEASE_TAMPER_WINDOW_MS). */
  windowMs?: number;
  /** Clock anchoring the window (default: now). */
  now?: Date;
}

/** The verdict classes the writer's ok= field produces. */
export type ReleaseTamperVerdict = 'ok' | 'fail';

/** One validated journal line inside or outside the evidence window. */
export interface ReleaseTamperLine {
  atMs: number;
  utcDay: string;
  verdict: ReleaseTamperVerdict;
  /** The writer's message after the stamp ('ok=False releases=89 findings=37'). */
  detail: string;
  releases: number;
  findings: number;
}

/**
 * The status doc's recorded state for the fold. 'read' means the file
 * parsed under the writer's contract; the other states are file- or
 * content-level facts the prompts quote verbatim.
 */
export interface ReleaseTamperStatusView {
  availability: 'read' | 'missing' | 'unreadable' | 'unparseable';
  /** status.checked_at as epoch ms; null unless availability is 'read' and the stamp parsed. */
  checkedAtMs: number | null;
  /** status.ok as recorded; null unless availability is 'read'. */
  ok: boolean | null;
  /** status.check / status.mode as recorded (scrubbed, capped); null when absent or not 'read'. */
  check: string | null;
  mode: string | null;
  /** counts.releases / counts.releases_failed / counts.findings as recorded; null when absent. */
  releases: number | null;
  releasesFailed: number | null;
  findings: number | null;
  /** status.findings_truncated as recorded; false when absent. */
  findingsTruncated: boolean;
  /** Finding reason tokens counted over status.findings, sorted by count then token, capped at REASONS_MAX. */
  reasonCounts: Array<{ reason: string; count: number }>;
  /** failed_releases entries in the writer's release-id shape, capped at FAILED_IDS_MAX. */
  failedReleaseIds: string[];
}

/** The repository name the fleet machinery records: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

const sha = (value: string): string => createHash('sha256').update(value).digest('hex').slice(0, 16);

const dayOfMs = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
const utcDayOf = (atMs: number): string => dayOfMs(atMs);

// ---------------------------------------------------------------------------
// Parse — one pass over the journal tail
// ---------------------------------------------------------------------------

/**
 * The writer's stamp shape: `time.strftime("%Y-%m-%d %H:%M:%S")` —
 * local wall time, no zone token. localTimestamp resolves it in this
 * host's own timezone, the same convention the sibling local-stamp
 * journals apply.
 */
const STAMP = '(\\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2}:\\d{2})';
const LINE = new RegExp(`^${STAMP} ok=(True|False) releases=(\\d+) findings=(\\d+)$`);
/** A line that opens like a record but fails the full contract is counted malformed. */
const TIMESTAMPED = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/;

/**
 * Pure: parse journal text into validated verdict lines plus the
 * count of timestamped rows that failed the writer's contract — bad
 * stamps, non-bool ok, unsafe counts or trailing text. Untimestamped
 * text (the writer's stderr diagnostics, partial appends, foreign
 * output) is ignored, never evidence.
 */
export function parseReleaseTamperJournal(text: string): { lines: ReleaseTamperLine[]; invalidRows: number } {
  const lines: ReleaseTamperLine[] = [];
  let invalidRows = 0;
  for (const raw of text.split('\n')) {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (line.trim() === '') continue;
    const m = LINE.exec(line);
    if (m === null) {
      if (TIMESTAMPED.test(line)) invalidRows += 1;
      continue;
    }
    const stamp = localTimestamp(m[1]!);
    if (!Number.isFinite(stamp.ms)) { invalidRows += 1; continue; }
    const releases = Number(m[3]);
    const findings = Number(m[4]);
    if (!Number.isSafeInteger(releases) || !Number.isSafeInteger(findings)) { invalidRows += 1; continue; }
    lines.push({
      atMs: stamp.ms,
      utcDay: utcDayOf(stamp.ms),
      verdict: m[2] === 'True' ? 'ok' : 'fail',
      detail: `ok=${m[2]} releases=${m[3]} findings=${m[4]}`,
      releases,
      findings,
    });
  }
  return { lines, invalidRows };
}

// ---------------------------------------------------------------------------
// Status doc — the writer's atomic per-run detail snapshot
// ---------------------------------------------------------------------------

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const nonNegativeOrNull = (value: unknown): number | null => {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  return Number.isSafeInteger(value) ? value : null;
};

/** Journal-recorded text is untrusted; flatten, scrub and cap before use. */
function fieldText(value: string, max = FIELD_MAX): string {
  return scrubSecrets(value).replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, max);
}

/** status.checked_at is `%Y-%m-%dT%H:%M:%S%z` local time with a numeric offset; Date.parse resolves it. */
function checkedAtMs(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

/** Finding reason tokens are writer-vocabulary identifiers; anything else never keys the histogram. */
const REASON_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
/** Release ids are directory names — commit shas and the two kept legacy names; anything else is skipped. */
const RELEASE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function emptyStatus(availability: ReleaseTamperStatusView['availability']): ReleaseTamperStatusView {
  return {
    availability, checkedAtMs: null, ok: null, check: null, mode: null,
    releases: null, releasesFailed: null, findings: null, findingsTruncated: false,
    reasonCounts: [], failedReleaseIds: [],
  };
}

/**
 * Pure: parse the status doc text into the fold's view. The writer's
 * contract requires a plain object carrying a boolean ok, a parseable
 * checked_at and a counts object; every other field is read
 * defensively. Anything else is 'unparseable' — the file at the
 * writer's path is not this check's product.
 */
export function parseReleaseTamperStatus(text: string): ReleaseTamperStatusView {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return emptyStatus('unparseable');
  }
  if (!isRecord(value) || typeof value['ok'] !== 'boolean' || !isRecord(value['counts'])) {
    return emptyStatus('unparseable');
  }
  const checked = checkedAtMs(value['checked_at']);
  if (checked === null) return emptyStatus('unparseable');
  const counts = value['counts'];
  const checkRaw = value['check'];
  const modeRaw = value['mode'];

  const reasons = new Map<string, number>();
  const findingsList = value['findings'];
  if (Array.isArray(findingsList)) {
    for (const entry of findingsList.slice(0, MAX_STATUS_FINDINGS)) {
      if (!isRecord(entry)) continue;
      const reason = entry['reason'];
      if (typeof reason !== 'string' || !REASON_RE.test(reason)) continue;
      reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
    }
  }
  const reasonCounts = [...reasons.entries()]
    .map(([reason, count]) => ({ reason, count }))
    .sort((a, b) => b.count - a.count || (a.reason < b.reason ? -1 : a.reason > b.reason ? 1 : 0))
    .slice(0, REASONS_MAX);

  const failedIds: string[] = [];
  const failedList = value['failed_releases'];
  if (Array.isArray(failedList)) {
    for (const entry of failedList) {
      if (typeof entry !== 'string' || !RELEASE_ID_RE.test(entry)) continue;
      if (!failedIds.includes(entry)) failedIds.push(entry);
      if (failedIds.length >= FAILED_IDS_MAX) break;
    }
  }

  return {
    availability: 'read',
    checkedAtMs: checked,
    ok: value['ok'],
    check: typeof checkRaw === 'string' && checkRaw !== '' ? fieldText(checkRaw) : null,
    mode: typeof modeRaw === 'string' && modeRaw !== '' ? fieldText(modeRaw) : null,
    releases: nonNegativeOrNull(counts['releases']),
    releasesFailed: nonNegativeOrNull(counts['releases_failed']),
    findings: nonNegativeOrNull(counts['findings']),
    findingsTruncated: value['findings_truncated'] === true,
    reasonCounts,
    failedReleaseIds: failedIds,
  };
}

// ---------------------------------------------------------------------------
// Fold — one pass over the parsed lines
// ---------------------------------------------------------------------------

/** Per-verdict evidence accumulated inside the window. */
export interface ReleaseTamperStat {
  verdict: ReleaseTamperVerdict;
  /** Lines of this verdict recorded inside the window. */
  count: number;
  /** Distinct UTC days the verdicts landed on. */
  days: Set<string>;
  /** Distinct scrubbed verdict texts, capped at PROMPT_SAMPLES_MAX. */
  samples: string[];
  /** True when more distinct samples existed than were kept. */
  sampleOverflow: boolean;
  /** Highest findings count any verdict of this class recorded. */
  maxFindings: number;
  firstMs: number | null;
  lastMs: number | null;
}

export interface ReleaseTamperFold {
  /** Per-verdict stats for every verdict seen inside the window. */
  stats: Map<ReleaseTamperVerdict, ReleaseTamperStat>;
  /** Parsed lines inside the window. */
  records: number;
  /** Parsed lines outside the window. */
  outsideWindow: number;
  /**
   * In-window verdicts stamped later than status.checked_at plus
   * RELEASE_TAMPER_STATUS_LAG_MS — runs whose status write did not
   * land. Always 0 unless the caller supplied a parsed checked_at.
   */
  lagging: number;
  /** Distinct UTC days the lagging verdicts landed on. */
  lagDays: Set<string>;
}

const newStat = (verdict: ReleaseTamperVerdict): ReleaseTamperStat =>
  ({ verdict, count: 0, days: new Set(), samples: [], sampleOverflow: false, maxFindings: 0, firstMs: null, lastMs: null });

function addSample(stat: ReleaseTamperStat, detail: string): void {
  const cleaned = fieldText(detail === '' ? '-' : detail);
  if (cleaned === '') return;
  if (stat.samples.includes(cleaned)) return;
  if (stat.samples.length >= PROMPT_SAMPLES_MAX) { stat.sampleOverflow = true; return; }
  stat.samples.push(cleaned);
}

/**
 * Pure: fold validated journal lines into per-verdict stats. Only
 * in-window lines count; when the caller supplies the status doc's
 * checked_at, verdicts stamped past it plus the write skew count as
 * lagging — each is a run whose write_status did not land.
 */
export function foldReleaseTamperEvidence(
  lines: readonly ReleaseTamperLine[],
  opts: { nowMs: number; windowMs?: number; statusCheckedAtMs?: number | null },
): ReleaseTamperFold {
  const windowMs = opts.windowMs ?? RELEASE_TAMPER_WINDOW_MS;
  const windowStart = opts.nowMs - windowMs;
  const until = opts.nowMs + RELEASE_TAMPER_FUTURE_SKEW_MS;
  const stats = new Map<ReleaseTamperVerdict, ReleaseTamperStat>();
  const lagDays = new Set<string>();
  let records = 0;
  let outsideWindow = 0;
  let lagging = 0;
  const checkedAt = opts.statusCheckedAtMs ?? null;
  const lagAfter = checkedAt === null ? null : checkedAt + RELEASE_TAMPER_STATUS_LAG_MS;
  for (const line of lines) {
    if (line.atMs < windowStart || line.atMs > until) {
      outsideWindow += 1;
      continue;
    }
    records += 1;
    let stat = stats.get(line.verdict);
    if (stat === undefined) {
      stat = newStat(line.verdict);
      stats.set(line.verdict, stat);
    }
    stat.count += 1;
    stat.days.add(line.utcDay);
    if (line.findings > stat.maxFindings) stat.maxFindings = line.findings;
    addSample(stat, line.detail);
    stat.firstMs = stat.firstMs === null ? line.atMs : Math.min(stat.firstMs, line.atMs);
    stat.lastMs = stat.lastMs === null ? line.atMs : Math.max(stat.lastMs, line.atMs);
    if (lagAfter !== null && line.atMs > lagAfter) {
      lagging += 1;
      lagDays.add(line.utcDay);
    }
  }
  return { stats, records, outsideWindow, lagging, lagDays };
}

// ---------------------------------------------------------------------------
// Cells — the emittable adverse conditions
// ---------------------------------------------------------------------------

/** The adverse cell kinds that can emit an item. */
export type ReleaseTamperCellKind = 'check-failed' | 'status-stale';

/** One emittable cell with the evidence it folds. */
export interface ReleaseTamperCell {
  kind: ReleaseTamperCellKind;
  /** The fail stat for check-failed; null for status-stale. */
  stat: ReleaseTamperStat | null;
  /** In-window verdict count behind a status-stale cell (unusable-artifact variant). */
  verdicts: number;
  /** Distinct UTC days behind a status-stale cell (unusable-artifact variant). */
  verdictDays: number;
}

/**
 * Pure: derive the emittable cells from folded stats and the status
 * view. check-failed needs RELEASE_TAMPER_MIN_FAILS ok=False verdicts
 * across RELEASE_TAMPER_MIN_DAYS distinct UTC days. status-stale fires
 * two ways on the same bars: the status artifact is missing,
 * unreadable or unparseable while verdicts keep landing (every live
 * run's write_status is failing or the file was replaced), or the
 * doc parses and RELEASE_TAMPER_MIN_FAILS verdicts across
 * RELEASE_TAMPER_MIN_DAYS days are stamped past checked_at plus the
 * write skew.
 */
export function releaseTamperCells(fold: ReleaseTamperFold, status: ReleaseTamperStatusView): ReleaseTamperCell[] {
  const cells: ReleaseTamperCell[] = [];
  const fail = fold.stats.get('fail');
  if (fail !== undefined && fail.count >= RELEASE_TAMPER_MIN_FAILS && fail.days.size >= RELEASE_TAMPER_MIN_DAYS) {
    cells.push({ kind: 'check-failed', stat: fail, verdicts: 0, verdictDays: 0 });
  }
  if (status.availability === 'read') {
    if (fold.lagging >= RELEASE_TAMPER_MIN_FAILS && fold.lagDays.size >= RELEASE_TAMPER_MIN_DAYS) {
      cells.push({ kind: 'status-stale', stat: null, verdicts: fold.lagging, verdictDays: fold.lagDays.size });
    }
  } else {
    const ok = fold.stats.get('ok');
    const verdicts = fold.records;
    const days = new Set<string>([...(ok?.days ?? []), ...(fail?.days ?? [])]);
    if (verdicts >= RELEASE_TAMPER_MIN_FAILS && days.size >= RELEASE_TAMPER_MIN_DAYS) {
      cells.push({ kind: 'status-stale', stat: null, verdicts, verdictDays: days.size });
    }
  }
  return cells;
}

// ---------------------------------------------------------------------------
// Item builders
// ---------------------------------------------------------------------------

/** The evidence pointers every prompt shares; the writer, its plist contract and both artifacts are named so the session can reproduce the fold. */
const EVIDENCE = 'The evidence is watch/release-tamper-check.launchd.log under the fleet runs directory (~/.ashlr-runs or $ASHLR_RUNS_DIR) — one \'<local-ts> ok=<True|False> releases=<n> findings=<n>\' line per invocation, appended by the ai.ashlr.release-tamper-check LaunchAgent (StartInterval 900 plus WatchPaths on the releases dir, ThrottleInterval 60) running /usr/bin/python3 -I -B ~/.ashlr-runs/bin/release-tamper-check.py — RELEASE-TAMPER-CHECK-1-rev4, a GATES v3 pinned ops file agents never edit. Each live run verifies every release under ~/.local/share/ashlr/releases against its manifest (sha256+size per file, unlisted/symlinked dist entries, current-release references, the install-time legacy baseline), writes watch/release-tamper-status.json atomically with the per-finding detail immediately before printing its verdict, and on any non-ok run also appends one TAMPER line to ~/.ashlr-runs/dispatch-events.log. Untimestamped stderr diagnostics share the log but cannot be windowed; the writer caps the log at 1 MiB with one .1 rotation.';

const NO_CHANGE = 'If the window has rolled forward, the findings were a one-off burst the later verdicts recovered from, the status artifact is healthy again, this checkout is not the fleet repository the journals describe, or the cause is pinned/host-side ops machinery outside this repo — report no-change and name the evidence.';

function spanText(firstMs: number | null, lastMs: number | null): string {
  if (firstMs === null || lastMs === null) return '';
  const first = new Date(firstMs).toISOString();
  const last = new Date(lastMs).toISOString();
  return first === last ? ` Recorded ${first}.` : ` Recorded ${first} through ${last}.`;
}

function coverageNote(truncated: boolean, invalidRows: number, outsideWindow: number): string {
  const notes: string[] = [];
  if (truncated) notes.push('the bounded tail dropped older rows, so every count is a lower bound');
  if (invalidRows > 0) notes.push(`${invalidRows} malformed or off-contract lines dropped`);
  if (outsideWindow > 0) notes.push(`${outsideWindow} lines outside the window not counted`);
  return notes.length === 0 ? '' : ` ${notes.join('; ')}.`;
}

function samplesText(stat: ReleaseTamperStat): string {
  if (stat.samples.length === 0) return 'no verdict text was recorded';
  const joined = stat.samples.map((s) => `'${s}'`).join(', ');
  return stat.sampleOverflow ? `${joined}, and more` : joined;
}

function countText(stat: ReleaseTamperStat): string {
  return `${stat.count} verdict(s) across ${stat.days.size} UTC days`;
}

function contextText(fold: ReleaseTamperFold): string {
  const ok = fold.stats.get('ok');
  if (ok === undefined) {
    return ' no ok=True verdict is recorded inside the window — every scheduled run that reached a verdict reported findings or failed';
  }
  const last = ok.lastMs === null ? '' : `, last at ${new Date(ok.lastMs).toISOString()}`;
  return ` the same window recorded ${ok.count} clean ok=True verdict(s)${last}`;
}

function statusAvailabilityText(status: ReleaseTamperStatusView): string {
  switch (status.availability) {
    case 'missing': return 'missing';
    case 'unreadable': return 'present but unreadable, not a regular file, or over the read bound';
    case 'unparseable': return 'present but not the check\'s status document (unparseable JSON or missing contract fields)';
    case 'read': return '';
  }
}

/**
 * The status snapshot sentence for the check-failed prompt. A parsed
 * doc is quoted with its checked_at so the agent can judge whether it
 * covers the recurring verdicts; anything else says exactly which
 * state was recorded.
 */
function statusSnapshotText(status: ReleaseTamperStatusView, failFirstMs: number | null): string {
  if (status.availability !== 'read' || status.checkedAtMs === null) {
    return `The status snapshot is ${statusAvailabilityText(status)} — per-finding detail is unavailable from this fold; read watch/release-tamper-status.json on the host.`;
  }
  const parts: string[] = [];
  parts.push(`ok=${status.ok === true ? 'True' : status.ok === false ? 'False' : 'unknown'}`);
  if (status.mode !== null) parts.push(`mode=${status.mode}`);
  if (status.releases !== null) parts.push(`${status.releases} release(s) checked`);
  if (status.releasesFailed !== null) parts.push(`${status.releasesFailed} failed`);
  if (status.findings !== null) parts.push(`${status.findings} finding(s)${status.findingsTruncated ? ' (list truncated at the writer cap)' : ''}`);
  if (status.reasonCounts.length > 0) {
    parts.push(`recurring reasons: ${status.reasonCounts.map((r) => `${r.reason}×${r.count}`).join(', ')}`);
  }
  if (status.failedReleaseIds.length > 0) {
    parts.push(`failed releases include ${status.failedReleaseIds.map((id) => `'${id}'`).join(', ')}`);
  }
  let text = `The newest recorded status (checked_at ${new Date(status.checkedAtMs).toISOString()}${status.check !== null ? `, check ${status.check}` : ''}) reports ${parts.join(', ')}.`;
  if (failFirstMs !== null && status.checkedAtMs < failFirstMs - RELEASE_TAMPER_STATUS_LAG_MS) {
    text += ' Its checked_at predates this window\'s first recorded failure — it may describe an earlier run than the recurring verdicts.';
  }
  return text;
}

function checkFailedPrompt(cell: ReleaseTamperCell, fold: ReleaseTamperFold, status: ReleaseTamperStatusView, truncated: boolean, invalidRows: number, outsideWindow: number): string {
  const stat = cell.stat!;
  return [
    `Phantom's release tamper check keeps reporting findings — ${countText(stat)} inside the window carry ok=False${stat.maxFindings > 0 ? `, with up to ${stat.maxFindings} finding(s) recorded on a single run` : ''}.`,
    '',
    `ok=False means the run recorded findings or failed fatally: manifest sha/size mismatches, unlisted or symlinked files under a release's dist/, a missing current or legacy release, an install-time legacy baseline mismatch, or a crashed check — the status doc's findings[].reason names which. This is the fleet's release-integrity gate: a real mismatch on a shipped artifact is a security event, while a benign drift class is checker noise worth a reviewed whitelist.${spanText(stat.firstMs, stat.lastMs)} Recorded verdicts: ${samplesText(stat)}.${coverageNote(truncated, invalidRows, outsideWindow)}${contextText(fold)}`,
    '',
    statusSnapshotText(status, stat.firstMs),
    '',
    EVIDENCE,
    '',
    `Find whether the findings are genuine before proposing anything: read watch/release-tamper-status.json on the host (read-only — the checker, the releases tree and the legacy baseline are pinned ops state agents never modify), match the recurring reason tokens against the writer's vocabulary, and decide which side owns the cause. A real content mismatch on a shipped release is a Security incident to report through the sanctioned channel, not a repo diff; manifest or signing drift this repository's release workflow produced is repo-side work; pinned checker or host-state causes are ops-side. If the recurring class is a known-benign shape the checker should exempt, that change is Security-reviewed ops work — report no-change and name the evidence. ${NO_CHANGE}`,
  ].join('\n');
}

function statusStalePrompt(cell: ReleaseTamperCell, status: ReleaseTamperStatusView, truncated: boolean, invalidRows: number, outsideWindow: number): string {
  const lead = status.availability === 'read' && status.checkedAtMs !== null
    ? `${cell.verdicts} verdict line(s) inside the window across ${cell.verdictDays} UTC day(s) are stamped later than the status file's newest checked_at ${new Date(status.checkedAtMs).toISOString()} — each is a run whose write_status did not land.`
    : `${cell.verdicts} verdict line(s) inside the window across ${cell.verdictDays} UTC day(s) keep landing while the status file is ${statusAvailabilityText(status)} — every live run's write_status is failing or the artifact was replaced.`;
  return [
    `Phantom's release tamper check keeps running but its status artifact stopped keeping up — ${lead}`,
    '',
    `Each live run writes watch/release-tamper-status.json atomically immediately before printing its verdict line, so a verdict newer than checked_at means that run's write_status raised (rc=2 — which also appends a TAMPER line to dispatch-events.log). The ok= verdict stream itself is unaffected: what is broken is the per-finding detail artifact humans and tools read. Untimestamped 'status write failed: <ExceptionType>' stderr lines in the same launchd log name the exception but cannot be windowed, so they are context, never counted evidence.${coverageNote(truncated, invalidRows, outsideWindow)}`,
    '',
    `Find why the status writes fail: check the watch/ directory's writability and free space, whether .release-tamper-status.* temp siblings are stuck, whether the file or its parent was replaced or permission-drifted, and the 'status write failed' lines interleaved in watch/release-tamper-check.launchd.log for the exception type. If the cause is pinned writer or host state — report no-change and name the evidence; if this checkout needs a repo-side artifact (a fleet/manifest.json inventory note or docs correction), land that. ${NO_CHANGE}`,
    '',
    EVIDENCE,
  ].join('\n');
}

function cellPrompt(cell: ReleaseTamperCell, fold: ReleaseTamperFold, status: ReleaseTamperStatusView, truncated: boolean, invalidRows: number, outsideWindow: number): string {
  switch (cell.kind) {
    case 'check-failed': return checkFailedPrompt(cell, fold, status, truncated, invalidRows, outsideWindow);
    case 'status-stale': return statusStalePrompt(cell, status, truncated, invalidRows, outsideWindow);
  }
}

function cellTitle(cell: ReleaseTamperCell): string {
  switch (cell.kind) {
    case 'check-failed': return 'release tamper check keeps reporting findings';
    case 'status-stale': return 'release tamper check verdicts outpace its status file';
  }
}

function releaseTamperItem(cell: ReleaseTamperCell, repo: string, fold: ReleaseTamperFold, status: ReleaseTamperStatusView, truncated: boolean, invalidRows: number, outsideWindow: number): CloudBacklogItem {
  return {
    id: `fleet-release-tamper-${sha(`release-tamper:${cell.kind}`)}`,
    title: cellTitle(cell).slice(0, MAX_TITLE_CHARS),
    prompt: cellPrompt(cell, fold, status, truncated, invalidRows, outsideWindow),
    area: 'release-tamper',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for the release tamper check's recurring adverse
 * verdicts and its status artifact falling behind the verdict stream.
 * Total: any read or fold failure yields no items rather than throwing
 * into discovery.
 */
export async function releaseTamperBacklogItems(opts: ReleaseTamperItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const home = opts.homeDir ?? homedir();
    // Same precedence the sibling fleet-evidence feeds apply: explicit dir,
    // then a non-empty ASHLR_RUNS_DIR, then ~/.ashlr-runs.
    const envRuns = process.env['ASHLR_RUNS_DIR']?.trim();
    const runsDir = opts.runsDir ?? (envRuns !== undefined && envRuns !== '' ? envRuns : join(home, '.ashlr-runs'));
    const journalPath = opts.journalPath ?? join(runsDir, RELEASE_TAMPER_LOG_RELATIVE);
    const statusPath = opts.statusPath ?? join(runsDir, RELEASE_TAMPER_STATUS_RELATIVE);
    const nowMs = (opts.now ?? new Date()).getTime();
    const ledger = await readLedgerTail(journalPath, RELEASE_TAMPER_TAIL_BYTES);
    if (ledger.state !== 'read') return [];

    // The status doc is enrichment and the lag reference; its own
    // availability is recorded evidence for the status-stale cell, never
    // a reason to drop the verdict fold.
    const statusFile = await readSource(statusPath, RELEASE_TAMPER_STATUS_MAX_BYTES, false);
    let status: ReleaseTamperStatusView;
    if (statusFile.state === 'missing') {
      status = emptyStatus('missing');
    } else if (statusFile.state !== 'healthy') {
      status = emptyStatus('unreadable');
    } else {
      status = parseReleaseTamperStatus(statusFile.text);
    }

    const { lines, invalidRows } = parseReleaseTamperJournal(ledger.text);
    const folded = foldReleaseTamperEvidence(lines, { nowMs, windowMs: opts.windowMs, statusCheckedAtMs: status.checkedAtMs });
    const items: CloudBacklogItem[] = [];
    for (const cell of releaseTamperCells(folded, status)) {
      items.push(releaseTamperItem(cell, repo, folded, status, ledger.truncated, invalidRows, folded.outsideWindow));
    }
    const limit = Math.max(1, Math.min(opts.limit ?? RELEASE_TAMPER_BACKLOG_MAX_ITEMS, RELEASE_TAMPER_ITEM_HARD_MAX));
    return items.slice(0, limit);
  } catch {
    return [];
  }
}
