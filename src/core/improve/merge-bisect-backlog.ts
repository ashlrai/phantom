/**
 * Merge-bisect pipeline journals → self-improvement backlog items.
 *
 * The merge-throughput pipeline (RQ-MERGE-THROUGHPUT-2) records two
 * append-only metrics journals under the fleet runs directory
 * (<runs>/metrics, <runs> = $ASHLR_RUNS_DIR or ~/.ashlr-runs):
 *
 *  - gate-times.jsonl — one {et, pr, seconds} row per measured merge
 *    gate, written by gateTimeRow (src/core/fleet/merge-bisect.ts). `et`
 *    is the writer's America/New_York stamp (`YYYY-MM-DD HH:MM:SS EST`
 *    or `EDT`), `pr` the pull request number and `seconds` the recorded
 *    gate duration.
 *  - red-master.jsonl — one {detected_et, culprit_sha, culprit_pr,
 *    fix_pr, fixed_et, minutes_to_fix} row per red-default-branch
 *    incident, written by redMasterRow. Unresolved incidents carry null
 *    culprit/fix/fixed fields; `minutes_to_fix` is the writer's own
 *    detection→fix span in minutes.
 *
 * Until now neither journal had a reader anywhere in src/ — the only
 * references were the row writers and their tests — and neither had a
 * producer: the bisect planners are probe-injected and the pipeline that
 * appends these rows lives ops-side. This feed is the reader for both;
 * syncGateTimes (src/core/drive/gate-times.ts) is the gate-times producer,
 * folding each merge-queue-loop cycle's merge-events ledger — the
 * once-per-PR queued → checks_passed boundaries, the merge queue's
 * required-check gate — into gateTimeRow lines for hub-repo PRs not
 * already recorded, while red-master rows still wait on the ops-side
 * pipeline. Two kinds of recorded evidence:
 *
 *  - Red-master incidents. A default branch that keeps going red is the
 *    factory's most expensive failure mode: every red window blocks or
 *    contaminates merges until a revert/fix lands. Recurring incidents
 *    across days mean the merge path keeps admitting breakage — a gate
 *    gap, an interaction the queue does not probe, or a culprit class
 *    the pipeline does not recognise. An incident whose latest journal
 *    row still records no fix after the grace window means a red master
 *    may be sitting unresolved.
 *  - Merge-gate latency. Gate seconds per PR are the merge queue's own
 *    latency evidence. Gates repeatedly exceeding the slow bar, or a
 *    late-window p95 that doubled against the early window, mean the
 *    required-check path is degrading — every merge pays it.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. Each journal is read once through readLedgerTail's
 *    bounded no-follow tail at MERGE_BISECT_TAIL_BYTES; nothing is
 *    written and no network is touched. A missing journal is the
 *    pipeline's normal never-run state and yields no items; an
 *    unreadable or non-file path yields no items either — this feed
 *    never guesses a tally, and never reports a missing journal as
 *    healthy.
 *  - Rows count only under the writers' contract. A gate-times line
 *    parses only as a complete {et, pr, seconds} row — an ET stamp the
 *    writer's own format produces, a nonnegative safe-integer PR and a
 *    nonnegative finite second count. A red-master line parses only as
 *    a complete incident row — both ET stamps in the writer's format,
 *    null-or-valid culprit/fix PRs, a null-or-bounded culprit sha, and
 *    the writer's own invariant that fixed_et and minutes_to_fix are
 *    null together or set together. Malformed lines are counted as
 *    invalid rows and skipped, never folded.
 *  - ET stamps name their own zone. The writer emits EST or EDT; the
 *    fold converts through the named offset (EST = UTC-5, EDT = UTC-4)
 *    and rejects anything else, so a stamp can never silently land in
 *    the wrong window.
 *  - Windowed on the event's own stamp. Only rows whose ET instant
 *    starts inside the 30-day window (plus the sibling skew tolerance
 *    on future stamps) fold; detected_et/fixed_et and et are the
 *    evidence's own timestamps.
 *  - Recurring means across days. The red-master cell emits a
 *    recurring item only when distinct incidents span at least
 *    MERGE_BISECT_RED_MASTER_MIN_DAYS UTC days, and an unresolved item
 *    only for incidents past MERGE_BISECT_OPEN_GRACE_MS with no
 *    recorded fix — one anomalous cluster never queues a session, and
 *    a fresh detection is not yet a stale fix.
 *  - An incident's latest row decides. Journal order is append order;
 *    when several rows share an incident key (same culprit identity and
 *    detection stamp) the last one stands, so a later fix record
 *    resolves the incident it answers.
 *  - Gate bars are recorded, not assumed. The slow bar is an absolute
 *    hour; the regression bar needs five samples in each window half
 *    and a late p95 at least double the early p95 with a 15-minute
 *    floor, so a tiny baseline cannot manufacture a regression.
 *  - Self-targeting is the fleet's own repository. Neither journal
 *    carries a repo column — the rows describe this install's merge
 *    pipeline — so items emit only when the discovery repo is the
 *    fleet's own (the phantom checkout), and they carry that repo.
 *    The prompts say the repo attribution is unrecorded and tell the
 *    session to resolve culprits through GitHub before scoping a fix.
 *  - Dedup is downstream. Item ids embed a hash of the signal kind
 *    only — never the tallies — so a refresh re-derives the same id
 *    and appendUserBacklogItems refreshes the stored prompt's evidence
 *    while id and title keep the dedupe invariants; a signal that
 *    resolves simply stops re-asserting.
 *  - Every emitted prompt keeps the evidence framing: counts are
 *    quoted only as recorded, truncated tails and invalid lines are
 *    named, and the brief names the journals, the row writers and the
 *    usual no-change escape.
 */
import { createHash } from 'node:crypto';
import { closeSync, constants, existsSync, fstatSync, openSync, readSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { HUB_REPOSITORY_IDENTITY } from '../authority/repository-binding.js';
import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { readLedgerTail } from '../router/outcomes.js';

/** Items one call may emit: recurring + unresolved red-master, slow + regressed gate times. */
export const MERGE_BISECT_BACKLOG_MAX_ITEMS = 4;
const MERGE_BISECT_ITEM_HARD_MAX = 12;
/** Bounded tail read of each journal; ~4 MiB matches the sibling fleet-evidence bound. */
export const MERGE_BISECT_TAIL_BYTES = 4 * 1024 * 1024;
/** Evidence window: thirty days — incidents are rare, so the sibling feeds' 7-day window would almost never reach the bars. */
export const MERGE_BISECT_WINDOW_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;
/** Future-skew allowance on event stamps, the sibling feeds' one-minute tolerance for clock drift. */
export const MERGE_BISECT_FUTURE_SKEW_MS = 60_000;
/** Distinct incidents and distinct UTC days a red-master cell needs before recurrence counts. */
export const MERGE_BISECT_RED_MASTER_MIN_INCIDENTS = 3;
export const MERGE_BISECT_RED_MASTER_MIN_DAYS = 2;
/** An incident whose latest row still records no fix must be at least this old before it counts as unresolved. */
export const MERGE_BISECT_OPEN_GRACE_MS = 24 * 60 * 60 * 1000;
/** Absolute slow-gate bar: an hour. */
export const MERGE_BISECT_GATE_SLOW_SECONDS = 3600;
/** Slow-gate rows inside the window needed before the item emits. */
export const MERGE_BISECT_GATE_SLOW_MIN = 3;
/** Samples each window half needs before a latency regression can be claimed. */
export const MERGE_BISECT_GATE_REGRESSION_MIN_SAMPLES = 5;
/** Late-half p95 must be at least this multiple of the early-half p95... */
export const MERGE_BISECT_GATE_REGRESSION_FACTOR = 2;
/** ...and at least this many seconds, so a tiny baseline cannot manufacture a regression. */
export const MERGE_BISECT_GATE_REGRESSION_FLOOR_SECONDS = 900;
/** The fleet's own repository label: merge-pipeline evidence is this install's machinery, never another target's. */
const FLEET_REPO_NAME = 'phantom';
/** Journal paths under the runs dir — the writers' own locations (merge-bisect.ts row docs). */
export const GATE_TIMES_JOURNAL_RELATIVE = join('metrics', 'gate-times.jsonl');
export const RED_MASTER_JOURNAL_RELATIVE = join('metrics', 'red-master.jsonl');
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** Quoted lists inside prompts stay bounded. */
const MAX_PRS_QUOTED = 8;
const MAX_INCIDENTS_QUOTED = 6;

const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const nonnegativeInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const positiveInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 1;
const finiteNonnegative = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;

/**
 * The writer's ET stamp: `YYYY-MM-DD HH:MM:SS EST|EDT` (etStamp in
 * merge-bisect.ts, en-US parts, America/New_York, short zone name).
 * EST is UTC-5 and EDT UTC-4; the stamp names its own offset, so the
 * fold converts without a timezone database and rejects every other
 * spelling.
 */
const ET_STAMP = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2}) (EST|EDT)$/;

/** ET stamp → epoch ms, or null when the string is not the writer's exact format or names an impossible date. */
export function parseMergeBisectEtStamp(raw: unknown): number | null {
  if (typeof raw !== 'string') return null;
  const m = ET_STAMP.exec(raw);
  if (m === null) return null;
  const [y, mo, d, h, mi, s] = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6])];
  const wall = Date.UTC(y, mo - 1, d, h, mi, s);
  const dt = new Date(wall);
  // Date.UTC normalizes out-of-range fields; a stamp the writer could
  // never emit (month 13, Feb 30) must not silently become a real day.
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d
    || dt.getUTCHours() !== h || dt.getUTCMinutes() !== mi || dt.getUTCSeconds() !== s) return null;
  return wall + (m[7] === 'EST' ? 5 : 4) * 3_600_000;
}

// ---------------------------------------------------------------------------
// gate-times.jsonl
// ---------------------------------------------------------------------------

/** One contract-valid gate-times row: the PR's recorded gate duration. */
export interface GateTimeRow {
  atMs: number;
  pr: number;
  seconds: number;
}

export interface GateTimeParse {
  rows: GateTimeRow[];
  invalidRows: number;
}

/**
 * Pure: parse one journal text into contract-valid gate-time rows. A
 * line counts once — as a row or as invalid — never both.
 */
export function parseGateTimesText(contents: string): GateTimeParse {
  const rows: GateTimeRow[] = [];
  let invalidRows = 0;
  for (const line of contents.split('\n')) {
    if (line.trim() === '') continue;
    let raw: unknown;
    try { raw = JSON.parse(line); } catch { invalidRows += 1; continue; }
    if (!object(raw)) { invalidRows += 1; continue; }
    const atMs = parseMergeBisectEtStamp(raw['et']);
    if (atMs === null || !nonnegativeInt(raw['pr']) || !finiteNonnegative(raw['seconds'])) {
      invalidRows += 1;
      continue;
    }
    rows.push({ atMs, pr: raw['pr'], seconds: raw['seconds'] });
  }
  return { rows, invalidRows };
}

// ---------------------------------------------------------------------------
// red-master.jsonl
// ---------------------------------------------------------------------------

/** One contract-valid red-master row: a recorded incident observation. */
export interface RedMasterRow {
  detectedMs: number;
  fixedMs: number | null;
  culpritSha: string | null;
  culpritPr: number | null;
  fixPr: number | null;
  minutesToFix: number | null;
}

export interface RedMasterParse {
  rows: RedMasterRow[];
  invalidRows: number;
}

const nullablePositiveInt = (v: unknown): v is number | null => v === null || positiveInt(v);
const nullableSha = (v: unknown): v is string | null =>
  v === null || (typeof v === 'string' && /^[0-9a-f]{4,64}$/i.test(v));

/**
 * Pure: parse one journal text into contract-valid red-master rows. The
 * writer's own invariant binds the fix fields: fixed_et and
 * minutes_to_fix are null together (an unresolved incident) or set
 * together (a recorded fix) — a row splitting them is off-contract.
 */
export function parseRedMasterText(contents: string): RedMasterParse {
  const rows: RedMasterRow[] = [];
  let invalidRows = 0;
  for (const line of contents.split('\n')) {
    if (line.trim() === '') continue;
    let raw: unknown;
    try { raw = JSON.parse(line); } catch { invalidRows += 1; continue; }
    if (!object(raw)) { invalidRows += 1; continue; }
    const detectedMs = parseMergeBisectEtStamp(raw['detected_et']);
    const fixedRaw = raw['fixed_et'];
    const fixedMs = fixedRaw === null ? null : parseMergeBisectEtStamp(fixedRaw);
    const culpritSha = raw['culprit_sha'];
    const culpritPr = raw['culprit_pr'];
    const fixPr = raw['fix_pr'];
    const minutesRaw = raw['minutes_to_fix'];
    const minutesToFix: number | null | undefined =
      minutesRaw === null ? null : (finiteNonnegative(minutesRaw) ? minutesRaw : undefined);
    if (detectedMs === null
      || (fixedRaw !== null && fixedMs === null)
      || minutesToFix === undefined
      || (fixedMs === null) !== (minutesToFix === null)
      || !nullableSha(culpritSha)
      || !nullablePositiveInt(culpritPr)
      || !nullablePositiveInt(fixPr)) {
      invalidRows += 1;
      continue;
    }
    rows.push({ detectedMs, fixedMs, culpritSha, culpritPr, fixPr, minutesToFix });
  }
  return { rows, invalidRows };
}

/**
 * `owner/repo#n` keys (lowercase, the pullRequestKey spelling) for every
 * contract-valid red-master row that names a culprit PR — the standing
 * breakage set `learnFleetOutcomes`'s optional `breakagePrKeys` joins
 * through a verdict row's own unambiguous PR claim.
 *
 * The journal carries no repo column: its rows describe this install's
 * merge pipeline, whose default branch is the hub repository's. Each
 * recorded culprit therefore resolves under BOTH of the repository's
 * reviewed labels (`ashlrai/phantom` and its pre-rename
 * `ashlrai/ashlr-hub` — one repositoryId, so a jobs-ledger PR URL
 * recorded under either spelling still claims the same merge). A row
 * with a null culprit_pr contributes nothing, and only contract-valid
 * rows count — invalid lines and culprits outside the bounded tail
 * window are simply absent evidence, never a fabricated key.
 */
export function redMasterBreakageKeys(contents: string): ReadonlySet<string> {
  const keys = new Set<string>();
  for (const row of parseRedMasterText(contents).rows) {
    if (row.culpritPr === null) continue;
    keys.add(`${HUB_REPOSITORY_IDENTITY.renamedName}#${row.culpritPr}`);
    keys.add(`${HUB_REPOSITORY_IDENTITY.legacyName}#${row.culpritPr}`);
  }
  return keys;
}

/**
 * Synchronous bounded-tail read of one journal — the sync mirror of
 * readLedgerTail's contract for callers that cannot await: last
 * `maxBytes` of a regular file, first partial line dropped when
 * truncated, O_NOFOLLOW so a symlinked journal is refused rather than
 * followed. Returns the text only on a clean read; every failure maps
 * to null so the caller contributes nothing.
 */
function readJournalTailSync(path: string, maxBytes: number): string | null {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return null;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) return null;
    const truncated = stat.size > maxBytes;
    const start = truncated ? stat.size - maxBytes : 0;
    const length = stat.size - start;
    const buf = Buffer.alloc(length);
    let offset = 0;
    while (offset < length) {
      const n = readSync(fd, buf, offset, length - offset, start + offset);
      if (n === 0) break;
      offset += n;
    }
    let text = buf.subarray(0, offset).toString('utf8');
    if (truncated) {
      const newline = text.indexOf('\n');
      text = newline < 0 ? '' : text.slice(newline + 1);
    }
    return text;
  } catch {
    return null;
  } finally {
    try { closeSync(fd); } catch { /* already closed */ }
  }
}

export interface RedMasterBreakageIndex {
  /** 'missing' = no journal file; 'read' = tail parsed; 'unreadable' = the file exists but cannot be trusted. */
  state: 'missing' | 'read' | 'unreadable';
  /**
   * `owner/repo#n` prKey → the recorded culprit commit, under BOTH hub
   * repository labels — the same dual-key rule redMasterBreakageKeys
   * applies, so a proposal PR recorded under either spelling joins.
   * Only contract-valid rows carrying a culprit_pr AND an exact
   * lowercase 40-hex culprit_sha contribute: the outcome ledger's
   * observed-event contract needs that commit, so a culprit the journal
   * named without one is absent evidence here, never a fabricated sha.
   * The newest qualifying row per PR wins, matching the journal's
   * append order.
   */
  byPr: ReadonlyMap<string, string>;
}

const CULPRIT_SHA40 = /^[0-9a-f]{40}$/;

/**
 * Synchronous red-master breakage index for the checkout-free outcome
 * observation pass (observe-sync.ts): the same bounded tail
 * mergeBisectBacklogItems reads, folded to the per-PR culprit commits
 * `phm improve observe`-family consumers join on. A missing journal is
 * a clean empty index; an existing-but-unreadable one reports
 * 'unreadable' and contributes nothing — recorded incidents are never
 * guessed.
 */
export function readRedMasterBreakageIndex(path: string, maxBytes = MERGE_BISECT_TAIL_BYTES): RedMasterBreakageIndex {
  const text = readJournalTailSync(path, maxBytes);
  if (text === null) {
    return { state: existsSync(path) ? 'unreadable' : 'missing', byPr: new Map() };
  }
  const byPr = new Map<string, string>();
  for (const row of parseRedMasterText(text).rows) {
    if (row.culpritPr === null || row.culpritSha === null || !CULPRIT_SHA40.test(row.culpritSha)) continue;
    byPr.set(`${HUB_REPOSITORY_IDENTITY.renamedName}#${row.culpritPr}`, row.culpritSha);
    byPr.set(`${HUB_REPOSITORY_IDENTITY.legacyName}#${row.culpritPr}`, row.culpritSha);
  }
  return { state: 'read', byPr };
}

// ---------------------------------------------------------------------------
// Fold — windowed cells
// ---------------------------------------------------------------------------

const utcDay = (atMs: number): string => new Date(atMs).toISOString().slice(0, 10);

const inWindow = (atMs: number, cutoffMs: number, untilMs: number): boolean =>
  atMs >= cutoffMs && atMs <= untilMs;

/** Nearest-rank percentile over an ascending-sorted sample; null on empty. */
function percentile(sorted: readonly number[], p: number): number | null {
  if (sorted.length === 0) return null;
  const rank = Math.min(sorted.length, Math.max(1, Math.ceil((p / 100) * sorted.length)));
  return sorted[rank - 1]!;
}

export interface GateTimeCell {
  /** Contract rows inside the window. */
  samples: number;
  /** Distinct UTC days the samples span. */
  days: number;
  /** Recorded percentiles over the window's seconds; null fields when no samples. */
  p50Seconds: number | null;
  p95Seconds: number | null;
  maxSeconds: number | null;
  /** Samples whose recorded seconds exceed the slow bar. */
  slowCount: number;
  /** Distinct PRs with at least one slow gate, ascending, bounded for quoting. */
  slowPrs: number[];
  /** Window-half regression evidence; nulls when a half lacks samples. */
  earlySamples: number;
  lateSamples: number;
  earlyP95Seconds: number | null;
  lateP95Seconds: number | null;
  /** ISO bounds of the window's samples; null when none. */
  firstSeen: string | null;
  lastSeen: string | null;
  /** True when the source tail was truncated or carried invalid lines: counts are floors. */
  lowerBound: boolean;
}

/**
 * Pure: fold contract-valid gate-time rows into one cell. The window is
 * split at its midpoint for the regression half; samples are the rows
 * themselves (a retried gate is its own measurement, as the writer
 * recorded it).
 */
export function foldGateTimeRows(
  rows: readonly GateTimeRow[],
  opts: { nowMs: number; windowDays?: number; lowerBound?: boolean },
): GateTimeCell {
  const windowDays = opts.windowDays ?? MERGE_BISECT_WINDOW_DAYS;
  const windowStart = opts.nowMs - windowDays * DAY_MS;
  const untilMs = opts.nowMs + MERGE_BISECT_FUTURE_SKEW_MS;
  const midMs = windowStart + (windowDays * DAY_MS) / 2;

  const inWindowRows = rows.filter((row) => inWindow(row.atMs, windowStart, untilMs));
  const sorted = inWindowRows.map((row) => row.seconds).sort((a, b) => a - b);
  const days = new Set(inWindowRows.map((row) => utcDay(row.atMs)));
  const slow = inWindowRows.filter((row) => row.seconds > MERGE_BISECT_GATE_SLOW_SECONDS);
  const slowPrs = [...new Set(slow.map((row) => row.pr))].sort((a, b) => a - b);
  const early = inWindowRows.filter((row) => row.atMs < midMs).map((row) => row.seconds).sort((a, b) => a - b);
  const late = inWindowRows.filter((row) => row.atMs >= midMs).map((row) => row.seconds).sort((a, b) => a - b);
  const times = inWindowRows.map((row) => row.atMs).sort((a, b) => a - b);

  return {
    samples: inWindowRows.length,
    days: days.size,
    p50Seconds: percentile(sorted, 50),
    p95Seconds: percentile(sorted, 95),
    maxSeconds: sorted.length > 0 ? sorted[sorted.length - 1]! : null,
    slowCount: slow.length,
    slowPrs,
    earlySamples: early.length,
    lateSamples: late.length,
    earlyP95Seconds: percentile(early, 95),
    lateP95Seconds: percentile(late, 95),
    firstSeen: times.length > 0 ? new Date(times[0]!).toISOString() : null,
    lastSeen: times.length > 0 ? new Date(times[times.length - 1]!).toISOString() : null,
    lowerBound: opts.lowerBound === true,
  };
}

/** True when the late half's p95 at least doubled the early half's, past the floor, on enough samples. */
export function gateRegression(cell: GateTimeCell): boolean {
  if (cell.earlySamples < MERGE_BISECT_GATE_REGRESSION_MIN_SAMPLES
    || cell.lateSamples < MERGE_BISECT_GATE_REGRESSION_MIN_SAMPLES) return false;
  if (cell.earlyP95Seconds === null || cell.lateP95Seconds === null) return false;
  return cell.lateP95Seconds >= MERGE_BISECT_GATE_REGRESSION_FACTOR * cell.earlyP95Seconds
    && cell.lateP95Seconds >= MERGE_BISECT_GATE_REGRESSION_FLOOR_SECONDS;
}

/** One red-master incident: the last journal row recorded for its key. */
export interface RedMasterIncident {
  /** Identity: culprit sha (or 'unknown') + culprit PR + detection instant. */
  key: string;
  detectedMs: number;
  detectedDay: string;
  culpritSha: string | null;
  culpritPr: number | null;
  fixPr: number | null;
  fixedMs: number | null;
  minutesToFix: number | null;
}

export interface RedMasterCell {
  /** Distinct incidents detected inside the window. */
  incidents: number;
  /** Distinct UTC days carrying an incident. */
  days: number;
  /** Incidents whose latest row records no fix and whose detection is past the grace window. */
  open: RedMasterIncident[];
  /** Incidents whose latest row records a fix. */
  resolved: number;
  /** minutes_to_fix across resolved incidents, ascending. */
  fixMinutes: number[];
  /** Distinct culprit PRs recorded, ascending, bounded for quoting. */
  culpritPrs: number[];
  /** Distinct fix PRs recorded, ascending, bounded for quoting. */
  fixPrs: number[];
  /** ISO bounds of incident detections; null when none. */
  firstDetected: string | null;
  lastDetected: string | null;
  /** True when the source tail was truncated or carried invalid lines: counts are floors. */
  lowerBound: boolean;
}

const incidentKey = (row: RedMasterRow): string =>
  `${row.culpritSha ?? 'unknown'}|${row.culpritPr ?? 'none'}|${row.detectedMs}`;

/**
 * Pure: fold contract-valid red-master rows into one cell. Rows group
 * into incidents by culprit identity + detection stamp; journal order
 * decides, so the last row per key is the incident's current record —
 * a later fix resolves it. "Open" means the kept row records no fix
 * AND the detection is older than the grace window: a fresh incident
 * is a fix in flight, not a stale one.
 */
export function foldRedMasterRows(
  rows: readonly RedMasterRow[],
  opts: { nowMs: number; windowDays?: number; lowerBound?: boolean },
): RedMasterCell {
  const windowDays = opts.windowDays ?? MERGE_BISECT_WINDOW_DAYS;
  const windowStart = opts.nowMs - windowDays * DAY_MS;
  const untilMs = opts.nowMs + MERGE_BISECT_FUTURE_SKEW_MS;
  const openBeforeMs = opts.nowMs - MERGE_BISECT_OPEN_GRACE_MS;

  const byKey = new Map<string, RedMasterRow>();
  for (const row of rows) {
    if (!inWindow(row.detectedMs, windowStart, untilMs)) continue;
    byKey.set(incidentKey(row), row); // append order: the last row per key stands
  }

  const incidents: RedMasterIncident[] = [...byKey.entries()].map(([key, row]) => ({
    key,
    detectedMs: row.detectedMs,
    detectedDay: utcDay(row.detectedMs),
    culpritSha: row.culpritSha,
    culpritPr: row.culpritPr,
    fixPr: row.fixPr,
    fixedMs: row.fixedMs,
    minutesToFix: row.minutesToFix,
  }));
  incidents.sort((a, b) => a.detectedMs - b.detectedMs);

  const open = incidents.filter((i) => i.fixedMs === null && i.detectedMs <= openBeforeMs);
  const resolved = incidents.filter((i) => i.fixedMs !== null);
  const fixMinutes = resolved.map((i) => i.minutesToFix).filter((v): v is number => v !== null).sort((a, b) => a - b);
  const culpritPrs = [...new Set(incidents.map((i) => i.culpritPr).filter((v): v is number => v !== null))].sort((a, b) => a - b);
  const fixPrs = [...new Set(resolved.map((i) => i.fixPr).filter((v): v is number => v !== null))].sort((a, b) => a - b);
  const times = incidents.map((i) => i.detectedMs);

  return {
    incidents: incidents.length,
    days: new Set(incidents.map((i) => i.detectedDay)).size,
    open,
    resolved: resolved.length,
    fixMinutes,
    culpritPrs,
    fixPrs,
    firstDetected: times.length > 0 ? new Date(Math.min(...times)).toISOString() : null,
    lastDetected: times.length > 0 ? new Date(Math.max(...times)).toISOString() : null,
    lowerBound: opts.lowerBound === true,
  };
}

/**
 * `owner/repo#n` (lowercase) → recorded follow-up fix count, folded from
 * the same contract-valid red-master rows. Each incident whose latest
 * journal row records a fix — `fixed_et`/`minutes_to_fix` set, the
 * writer's resolved half — and names a culprit PR counts once against
 * that PR: the merge observably broke the default branch and the
 * journal recorded the fix that put it back. That is exactly the
 * pr.* telemetry `followUpFixes` field's evidence — the count
 * scoring.ts's quality() subtracts per recorded fix.
 *
 * Only resolved incidents count. An open incident is breakage evidence
 * (the breakage-key fold outcome-learning already consumes), not a
 * recorded fix — an in-flight fix is not yet a fix — and a culprit the
 * journal never attributes contributes nothing. Rows group into
 * incidents by culprit identity + detection stamp with the last row per
 * key standing, the same contract foldRedMasterRows applies, so a
 * re-recorded fix never double-counts and a later unresolved row
 * retracts the count. The repo caveat is redMasterBreakageKeys' own:
 * the journal carries no repo column, so each count lands under BOTH
 * of the hub repository's reviewed labels — a jobs-ledger PR URL
 * recorded under either spelling claims the same merge. No window
 * applies: every resolved incident the bounded tail still carries is
 * evidence, and a truncated tail simply counts fewer — recorded
 * floors, never fabricated totals.
 */
export function redMasterFollowUpFixCounts(contents: string): ReadonlyMap<string, number> {
  const byKey = new Map<string, RedMasterRow>();
  for (const row of parseRedMasterText(contents).rows) {
    byKey.set(incidentKey(row), row); // append order: the last row per key stands
  }
  const counts = new Map<string, number>();
  for (const row of byKey.values()) {
    if (row.fixedMs === null || row.culpritPr === null) continue;
    for (const repo of [HUB_REPOSITORY_IDENTITY.renamedName, HUB_REPOSITORY_IDENTITY.legacyName]) {
      const key = `${repo}#${row.culpritPr}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  return counts;
}

// ---------------------------------------------------------------------------
// Items
// ---------------------------------------------------------------------------

const sha = (value: string): string => createHash('sha256').update(value).digest('hex').slice(0, 16);

const NO_CHANGE = 'If the window has rolled forward, master stayed green through the recorded incidents (each was reverted or fixed inside its own window and the journal simply kept the evidence), the unresolved rows reflect fixes that landed without a journal fix record — check the default branch first — the slow gates traced to a since-shipped check or runner change, or the cause is ops-side merge-pipeline state this repository does not own — report no-change and name the evidence.';

/** The evidence pointers every prompt shares; the journals, writers and row contracts are named so the session can reproduce the fold. */
const EVIDENCE = 'The evidence is the pair of append-only journals metrics/gate-times.jsonl and metrics/red-master.jsonl under the fleet runs directory (~/.ashlr-runs or $ASHLR_RUNS_DIR), read once each through a bounded tail. gate-times.jsonl carries one {et, pr, seconds} row per measured merge gate and red-master.jsonl one {detected_et, culprit_sha, culprit_pr, fix_pr, fixed_et, minutes_to_fix} row per red-default-branch incident; both are written by gateTimeRow and redMasterRow in src/core/fleet/merge-bisect.ts (the RQ-MERGE-THROUGHPUT-2 merge pipeline), with America/New_York `YYYY-MM-DD HH:MM:SS EST|EDT` stamps and unresolved incidents carrying null fix fields. Neither journal carries a repo column — the rows describe this install\'s merge pipeline, so culprit attribution goes through GitHub, not the row.';

const REPRO = 'Reproduce the fold by reading each journal directly, keeping rows whose ET stamp lands inside the window (EST = UTC-5, EDT = UTC-4), grouping red-master rows into incidents by culprit identity plus detection stamp with the last row per key standing, and tallying gate seconds per window half.';

const FLOOR = ' (The journal tail was truncated or carried invalid lines, so every count above is a recorded floor, not a total.)';

function fmtSeconds(seconds: number): string {
  return seconds >= 3600 ? `${(seconds / 3600).toFixed(1)}h` : `${Math.round(seconds / 60)}m`;
}

function fmtPrs(prs: readonly number[]): string {
  const shown = prs.slice(0, MAX_PRS_QUOTED).join(', ');
  return prs.length > MAX_PRS_QUOTED ? `${shown} and ${prs.length - MAX_PRS_QUOTED} more` : shown;
}

function recurringPrompt(cell: RedMasterCell, windowDays: number): string {
  const minutes = cell.fixMinutes;
  const fixStats = minutes.length > 0
    ? `Recorded fixes took a median of ${fmtSeconds(percentile(minutes, 50)!)} and at most ${fmtMinutesText(percentile(minutes, 100)!)} across ${minutes.length} resolved incident(s).`
    : 'No resolved incident inside the window recorded a fix span.';
  const culpritText = cell.culpritPrs.length > 0 ? ` Culprit PRs recorded: ${fmtPrs(cell.culpritPrs)}.` : '';
  const openText = cell.open.length > 0 ? ` ${cell.open.length} incident(s) still show no recorded fix past the grace window.` : '';
  const lead = `The default branch keeps going red — ${cell.incidents} distinct red-master incident(s) across ${cell.days} UTC day(s) inside the ${windowDays}-day window, the self-improvement work this backlog exists for.`;
  const scope = `Recurring red master means the merge path keeps admitting breakage: a required check that does not cover what merges break, a merge-queue interaction the batch probe misses, or a culprit class the pipeline does not recognise. Pull the recorded incidents (gh pr view on the culprit and fix PRs, gh run list on the default branch for the detected days), find the common cause, and fix what lives in this repository — a missing gate, a flaky required check, or a merge-bisect gap. Run the affected suite. ` + NO_CHANGE;
  const lines = [lead, '',
    `Each incident is one recorded detection; the journal rows are evidence, not the defect.${culpritText}${cell.fixPrs.length > 0 ? ` Fix PRs recorded: ${fmtPrs(cell.fixPrs)}.` : ''} ${fixStats}${openText}${cell.lowerBound ? FLOOR : ''}`,
    `Incident window: ${cell.firstDetected ?? 'unrecorded'} through ${cell.lastDetected ?? 'unrecorded'} (UTC).`,
    '', EVIDENCE, '', REPRO, '', scope];
  return lines.join('\n');
}

function fmtMinutesText(minutes: number): string {
  return minutes >= 60 ? `${(minutes / 60).toFixed(1)}h` : `${Math.round(minutes)}m`;
}

function openPrompt(cell: RedMasterCell, windowDays: number, nowMs: number): string {
  const shown = cell.open.slice(0, MAX_INCIDENTS_QUOTED);
  const rest = cell.open.length - shown.length;
  const incidentLines = shown.map((i) => {
    const culprit = i.culpritPr !== null ? `culprit PR #${i.culpritPr}` : i.culpritSha !== null ? `culprit ${i.culpritSha.slice(0, 12)}` : 'culprit unattributed';
    const ageHours = Math.max(0, Math.floor((nowMs - i.detectedMs) / 3_600_000));
    return `- detected ${i.detectedDay} (${ageHours}h ago): ${culprit}, no fix_pr or fixed_et recorded`;
  });
  if (rest > 0) incidentLines.push(`- …and ${rest} more unresolved incident(s) inside the window`);
  const lead = `${cell.open.length} red-master incident(s) inside the ${windowDays}-day window still record no fix past the ${MERGE_BISECT_OPEN_GRACE_MS / 3_600_000}h grace window — the default branch may be red right now, the self-improvement work this backlog exists for.`;
  const scope = `First check whether the default branch is red NOW (gh run list on the default branch, the repo's required checks): a still-red master is a fix-forward emergency — find the culprit commit (git log on the detected days, the recorded culprit PR when present) and open the revert or fix PR through the normal queue. If master is green, the journal's fix half never recorded the resolution — report that evidence and treat the pipeline's fix-recording path as the defect. ` + NO_CHANGE;
  const lines = [lead, '', ...incidentLines, '',
    `Resolved context: ${cell.resolved} incident(s) inside the window did record fixes${cell.lowerBound ? FLOOR : ''}`,
    '', EVIDENCE, '', REPRO, '', scope];
  return lines.join('\n');
}

function slowGatePrompt(cell: GateTimeCell, windowDays: number): string {
  const lead = `${cell.slowCount} recorded merge gate(s) exceeded ${MERGE_BISECT_GATE_SLOW_SECONDS / 3600}h inside the ${windowDays}-day window across ${cell.days} UTC day(s) of gate activity — every merge pays that latency, the self-improvement work this backlog exists for.`;
  const scope = `Slow gates are evidence, not the defect — what is in scope is which required check dominates the recorded seconds: read the merge-queue check runs for the recorded PRs (gh pr checks, gh run view --log-failed on the slow ones), and fix what lives here — a check that should be sharded, cached or moved off the required path, or a flake that turns every gate into a retry storm. If the slow rows trace to one infra incident (a runner outage, a queue stall) that has since recovered, report no-change and name it. ` + NO_CHANGE;
  const lines = [lead, '',
    `Gate seconds inside the window — p50 ${cell.p50Seconds === null ? 'unrecorded' : fmtSeconds(cell.p50Seconds)}, p95 ${cell.p95Seconds === null ? 'unrecorded' : fmtSeconds(cell.p95Seconds)}, max ${cell.maxSeconds === null ? 'unrecorded' : fmtSeconds(cell.maxSeconds)} across ${cell.samples} recorded gate(s). PRs with at least one slow gate: ${cell.slowPrs.length > 0 ? fmtPrs(cell.slowPrs) : 'unrecorded'}.${cell.lowerBound ? FLOOR : ''}`,
    `Gate window: ${cell.firstSeen ?? 'unrecorded'} through ${cell.lastSeen ?? 'unrecorded'} (UTC).`,
    '', EVIDENCE, '', REPRO, '', scope];
  return lines.join('\n');
}

function regressionPrompt(cell: GateTimeCell, windowDays: number): string {
  const lead = `Recorded merge-gate p95 latency more than doubled inside the ${windowDays}-day window — early half p95 ${cell.earlyP95Seconds === null ? 'unrecorded' : fmtSeconds(cell.earlyP95Seconds)} over ${cell.earlySamples} gate(s), late half p95 ${cell.lateP95Seconds === null ? 'unrecorded' : fmtSeconds(cell.lateP95Seconds)} over ${cell.lateSamples} gate(s) — the required-check path is degrading, the self-improvement work this backlog exists for.`;
  const scope = `A doubling p95 is evidence of drift, not proof of cause — what is in scope is finding what changed mid-window: compare the required checks and their durations across the two halves (gh run list on recent merges, the check-suite timings jobs.jsonl and CI records carry), and fix what lives here — a newly-required slow check, a flake rate that grew, a runner pool that shrank. If the late half's samples trace to one bounded incident (a deploy freeze, a CI outage) already recovered, report no-change and name it. ` + NO_CHANGE;
  const lines = [lead, '',
    `All-window context — p50 ${cell.p50Seconds === null ? 'unrecorded' : fmtSeconds(cell.p50Seconds)}, p95 ${cell.p95Seconds === null ? 'unrecorded' : fmtSeconds(cell.p95Seconds)}, max ${cell.maxSeconds === null ? 'unrecorded' : fmtSeconds(cell.maxSeconds)} across ${cell.samples} recorded gate(s) on ${cell.days} UTC day(s).${cell.slowCount > 0 ? ` ${cell.slowCount} gate(s) exceeded the ${MERGE_BISECT_GATE_SLOW_SECONDS / 3600}h slow bar.` : ''}${cell.lowerBound ? FLOOR : ''}`,
    '', EVIDENCE, '', REPRO, '', scope];
  return lines.join('\n');
}

function redMasterRecurringItem(cell: RedMasterCell, windowDays: number, repo: string): CloudBacklogItem {
  const title = `Default branch keeps recording red-master incidents`;
  const id = `merge-bisect-redmaster-recurring-${sha('merge-bisect:red-master:recurring')}`;
  return {
    id,
    title: title.slice(0, MAX_TITLE_CHARS),
    prompt: recurringPrompt(cell, windowDays),
    area: 'red-master',
    priority: 2,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

export interface MergeBisectBacklogOptions {
  /** Runs dir holding metrics/gate-times.jsonl + metrics/red-master.jsonl; $ASHLR_RUNS_DIR wins when set. */
  runsDir?: string;
  /** Journal path overrides (default: <runsDir>/metrics/<name>). */
  gateTimesPath?: string;
  redMasterPath?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo?: string;
  /** Evidence window in days (default MERGE_BISECT_WINDOW_DAYS). */
  windowDays?: number;
  /** Most items one call emits (default MERGE_BISECT_BACKLOG_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Clock anchoring the window (default: now). */
  now?: Date;
}

/**
 * Backlog items for recurring red-master incidents, unresolved incident
 * rows past the grace window, slow merge gates and regressed gate
 * latency. Total: a missing journal, an unreadable journal, or any read
 * or fold failure yields no items rather than throwing into discovery.
 * Items emit only when `repo` names the fleet's own repository — the
 * journals describe this install's merge pipeline, not another target's.
 */
export async function mergeBisectBacklogItems(opts: MergeBisectBacklogOptions = {}): Promise<CloudBacklogItem[]> {
  try {
    const repo = (opts.repo ?? '').trim();
    if (repo === '' || repo.split('/').pop()?.trim().toLowerCase() !== FLEET_REPO_NAME) return [];
    const home = opts.homeDir ?? homedir();
    const envRuns = process.env['ASHLR_RUNS_DIR']?.trim();
    const runsDir = opts.runsDir ?? (envRuns !== undefined && envRuns !== '' ? envRuns : join(home, '.ashlr-runs'));
    const gateTimesPath = opts.gateTimesPath ?? join(runsDir, GATE_TIMES_JOURNAL_RELATIVE);
    const redMasterPath = opts.redMasterPath ?? join(runsDir, RED_MASTER_JOURNAL_RELATIVE);
    const windowDays = opts.windowDays !== undefined && Number.isFinite(opts.windowDays) && opts.windowDays > 0
      ? opts.windowDays
      : MERGE_BISECT_WINDOW_DAYS;
    const nowMs = (opts.now ?? new Date()).getTime();

    const [gateTail, redTail] = await Promise.all([
      readLedgerTail(gateTimesPath, MERGE_BISECT_TAIL_BYTES),
      readLedgerTail(redMasterPath, MERGE_BISECT_TAIL_BYTES),
    ]);
    if (gateTail.state !== 'read' && gateTail.state !== 'missing') return [];
    if (redTail.state !== 'read' && redTail.state !== 'missing') return [];

    const gateParsed: GateTimeParse = gateTail.state === 'read'
      ? parseGateTimesText(gateTail.text)
      : { rows: [], invalidRows: 0 };
    const redParsed: RedMasterParse = redTail.state === 'read'
      ? parseRedMasterText(redTail.text)
      : { rows: [], invalidRows: 0 };
    const gateLower = gateTail.state === 'read' && (gateTail.truncated || gateParsed.invalidRows > 0);
    const redLower = redTail.state === 'read' && (redTail.truncated || redParsed.invalidRows > 0);

    const gateCell = foldGateTimeRows(gateParsed.rows, { nowMs, windowDays, lowerBound: gateLower });
    const redCell = foldRedMasterRows(redParsed.rows, { nowMs, windowDays, lowerBound: redLower });

    const limit = Math.max(1, Math.min(opts.limit ?? MERGE_BISECT_BACKLOG_MAX_ITEMS, MERGE_BISECT_ITEM_HARD_MAX));
    const items: CloudBacklogItem[] = [];
    const push = (item: CloudBacklogItem): void => {
      if (items.length < limit) items.push(item);
    };

    const recurring = redCell.incidents >= MERGE_BISECT_RED_MASTER_MIN_INCIDENTS && redCell.days >= MERGE_BISECT_RED_MASTER_MIN_DAYS;
    if (recurring) push(redMasterRecurringItem(redCell, windowDays, repo));
    if (redCell.open.length > 0) push(redMasterOpenItem(redCell, windowDays, repo, nowMs));
    if (gateCell.slowCount >= MERGE_BISECT_GATE_SLOW_MIN) push(gateSlowItem(gateCell, windowDays, repo));
    if (gateRegression(gateCell)) push(gateRegressionItem(gateCell, windowDays, repo));
    return items;
  } catch {
    return [];
  }
}

function redMasterOpenItem(cell: RedMasterCell, windowDays: number, repo: string, nowMs: number): CloudBacklogItem {
  const title = `Red-master incident(s) record no fix past the grace window`;
  const id = `merge-bisect-redmaster-open-${sha('merge-bisect:red-master:open')}`;
  return {
    id,
    title: title.slice(0, MAX_TITLE_CHARS),
    prompt: openPrompt(cell, windowDays, nowMs),
    area: 'red-master',
    priority: 1,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

function gateSlowItem(cell: GateTimeCell, windowDays: number, repo: string): CloudBacklogItem {
  const title = `Recorded merge gates keep exceeding the slow bar`;
  const id = `merge-bisect-gate-slow-${sha('merge-bisect:gate-times:slow')}`;
  return {
    id,
    title: title.slice(0, MAX_TITLE_CHARS),
    prompt: slowGatePrompt(cell, windowDays),
    area: 'merge-gate',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

function gateRegressionItem(cell: GateTimeCell, windowDays: number, repo: string): CloudBacklogItem {
  const title = `Recorded merge-gate p95 latency keeps rising`;
  const id = `merge-bisect-gate-regression-${sha('merge-bisect:gate-times:regression')}`;
  return {
    id,
    title: title.slice(0, MAX_TITLE_CHARS),
    prompt: regressionPrompt(cell, windowDays),
    area: 'merge-gate',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}
