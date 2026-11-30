/**
 * Eng Ops self-aware incident WORK journals → self-improvement backlog items.
 *
 * `~/.ashlr-runs/bin/self_aware.py` (pinned ops machinery, outside this
 * repository) detects incidents and writes per-incident RQ outbox rows to
 * <runs>/ledger/rq-outbox.jsonl; the INCIDENT-LANE-1 pass
 * (`~/.ashlr-runs/bin/incident_lane.py`, imported by dispatchd each tick)
 * mints INC-<key> work items for the non-readonly detector prefixes and
 * journals their lifecycle to <runs>/ledger/incident-lane.jsonl — one row
 * per queued/launched/done/ended/closed/requeued/report event per incident
 * key, detail carrying the launch lane, the RESULT word, the close reason
 * or the report verdict. Until now BOTH journals had no readers: the
 * sibling self-aware fold reads only ledger/incidents.jsonl (the detector
 * episode stream), autofix consumes the INCIDENT-<key>.md bus files per
 * incident, and nothing aggregated what happened to the minted work
 * itself — which incident classes launch and finish, which finish EMPTY,
 * which queue items never launch, and which incidents re-mint work every
 * time a new detector episode opens.
 *
 * selfAwareWorkBacklogItems carries that work-outcome fold into
 * discoverBacklog, so `phm improve discover` and the scheduler's
 * autoDiscover queue it exactly like the sibling detector, stuck-job,
 * stray-stop and fleet-evidence feeds beside it.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. Both journals are read once each through readLedgerTail's
 *    bounded no-follow tail; nothing is written and no network is
 *    touched. A missing, unreadable or non-file incident-lane journal
 *    yields no items; a missing rq-outbox journal only drops the summary
 *    enrichment (counts never depend on it).
 *  - Recorded rows only. A lane row counts only when its own fields
 *    validate — an event in the writer's closed vocabulary
 *    (queued/launched/done/ended/closed/requeued/report), a non-empty
 *    key, a parseable ts inside the window; anything else is skipped,
 *    never guessed. An outbox row enriches only when its key and ts
 *    validate; its summary/rq/owner are quoted sanitized or omitted.
 *  - Lifecycle is the journal's own record, never assumed. 'queued'
 *    (detail 'reopened' when the record was already terminal and a newer
 *    detector episode re-minted it), 'launched' (detail = lane),
 *    'done' (detail 'pr' — the only non-EMPTY success the writer
 *    records), 'ended' (detail = the RESULT word, 'EMPTY' for
 *    RESULT EMPTY), 'closed' (detail = close reason), 'requeued' (the
 *    incident still open so the item went back to queue) and 'report'
 *    (read-only detector verdicts that never launch by design) are
 *    counted verbatim; tallies the journal does not record stay unknown.
 *  - Materiality is recorded recurrence across days. A (kind, class)
 *    cell emits only at its own bar — EMPTY endings, re-mint churn or
 *    never-launched minted keys — each requiring the count AND at least
 *    SELF_AWARE_WORK_MIN_DAYS distinct UTC days, so one burst never
 *    queues a session while a pattern that keeps recurring does.
 *  - Classes stay separate because they need different fixes:
 *    'lane-stall' (d- keys), 'launchd-exit'/'launchd-runs'/'launchd'
 *    (b- keys), 'host-load' (e- keys), 'release-draft' (a- keys),
 *    'release-autorun' (g- keys), 'install-hash' (c- keys, report-only
 *    by the lane's own spec), 'mergedrop' (m- keys) and 'other'.
 *  - Truncation is stated, never hidden. When the lane journal's bounded
 *    tail cut older rows the cell's counts are a lower bound and the
 *    prompt says so.
 *  - The detector, the minting pass, its pinned prompt templates and the
 *    launchd/host machinery the incidents name are pinned ops machinery.
 *    Items therefore emit only when the backlog target's repository name
 *    is 'phantom' — the same last-segment rule the sibling fleet-evidence
 *    sources apply — and their prompts direct sessions to fix what this
 *    repository owns (the queue, admission, lane supply and dispatch
 *    code in src/core that decides whether and where incident jobs
 *    launch, the fleet's work-spec and outcome recording, every
 *    TS-side reader of this evidence) or report no-change naming
 *    pinned/owner-side causes.
 *  - Dedup is downstream. The item id hashes the cell identity (kind +
 *    class — never counts, keys' volatile hash suffixes or timestamps),
 *    so a refresh re-derives the same id while the cell stays material
 *    and a recovered cell simply stops re-adding.
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { parseLedgerTs } from '../metrics/loop.js';
import { readLedgerTail } from '../router/outcomes.js';
import { scrubSecrets } from '../util/scrub.js';

/** Items one call may emit; cells are bounded by class diversity (ten classes, three kinds each). */
export const SELF_AWARE_WORK_MAX_ITEMS = 8;
const SELF_AWARE_WORK_ITEM_HARD_MAX = 25;
/**
 * Evidence window: fourteen days. Work outcomes (launch → end → close →
 * re-mint) are far burstier than the detector's open episodes — a 72h
 * window like the sibling feed's sees almost no endings — while the
 * bounded tail still caps memory and truncation is stated as a lower
 * bound.
 */
export const SELF_AWARE_WORK_WINDOW_HOURS = 336;
/** Distinct UTC days a cell's signal must span — the recurrence bar every emit kind shares. */
export const SELF_AWARE_WORK_MIN_DAYS = 2;
/** 'ended EMPTY' rows one class needs inside the window before EMPTY finishes count as recurring. */
export const SELF_AWARE_WORK_EMPTY_MIN = 3;
/** 'queued reopened' rows one class needs inside the window before re-mint churn counts as recurring. */
export const SELF_AWARE_WORK_CHURN_MIN = 20;
/** Never-launched incident keys one class needs inside the window before minted-but-unlaunched work counts. */
export const SELF_AWARE_WORK_UNLAUNCHED_MIN = 3;
/** Bounded tails; both journals are small today but grow with detector ticks. */
const INCIDENT_LANE_TAIL_BYTES = 4 * 1024 * 1024;
const RQ_OUTBOX_TAIL_BYTES = 4 * 1024 * 1024;
/** Journal files under <runsDir>/ledger/. */
const INCIDENT_LANE_FILE = 'incident-lane.jsonl';
const RQ_OUTBOX_FILE = 'rq-outbox.jsonl';
/** The writer's lifecycle event vocabulary (incident_lane.py). */
const WORK_EVENTS = new Set(['queued', 'launched', 'done', 'ended', 'closed', 'requeued', 'report']);
/** Lane keys end in '-' + sha256(raw detector key)[:8] (incident_lane.slug). */
const LANE_KEY_HASH = /-[0-9a-f]{8}$/;
/**
 * incident_lane.slug truncates the slugified detector key to 55 chars
 * before appending the hash; the outbox key slugifies the same raw key
 * without truncation, so the lane slug always equals the outbox slug's
 * first 55 chars (minus trailing dashes).
 */
const OUTBOX_SLUG_CHARS = 55;
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** Ledger-recorded text is unbounded; flatten, scrub and cap before use. */
const MAX_FIELD_CHARS = 120;
/** Distinct incident keys quoted inside one prompt. */
const MAX_PROMPT_KEYS = 4;
/** The fleet's own repository label: detector evidence is this install's machinery, never another target's. */
const FLEET_REPO_NAME = 'phantom';

export interface SelfAwareWorkItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Runs dir holding ledger/incident-lane.jsonl and ledger/rq-outbox.jsonl; $ASHLR_RUNS_DIR wins when set. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Evidence window in hours (default SELF_AWARE_WORK_WINDOW_HOURS). */
  windowHours?: number;
  /** Most items one call emits (default SELF_AWARE_WORK_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Clock anchoring the window (default: now). */
  now?: Date;
}

/** The fold classes; they need different fixes so they never share a cell. */
export type SelfAwareWorkClass =
  | 'release-draft' | 'launchd-exit' | 'launchd-runs' | 'launchd' | 'install-hash'
  | 'lane-stall' | 'host-load' | 'release-autorun' | 'mergedrop' | 'other';

/** One validated incident-lane row: when it happened (epoch ms), the writer's event and detail. */
export interface SelfAwareWorkEvent {
  event: 'queued' | 'launched' | 'done' | 'ended' | 'closed' | 'requeued' | 'report';
  /** The lane key verbatim (slug + '-' + 8-hex detector-key hash). */
  key: string;
  /** The row's own detail field: lane name, RESULT word, close reason, 'reopened' or verdict — '' when absent. */
  detail: string;
  atMs: number;
}

/** One validated rq-outbox row reduced to its enrichment fields, indexed by truncated slug. */
export interface SelfAwareOutboxEntry {
  /** Outbox slug truncated to the lane-key slug width — the join key. */
  slug: string;
  /** The raw detector key verbatim (e.g. 'd:claude', 'g:v3.30.51:…'). */
  key: string;
  rq: string | null;
  owner: string | null;
  summary: string | null;
  atMs: number;
}

/** One incident key's recorded work lifecycle inside the window. */
export interface SelfAwareWorkKey {
  cls: SelfAwareWorkClass;
  /** Lane key verbatim. */
  key: string;
  /** The slug the rq-outbox join uses (lane key minus its hash suffix). */
  slug: string;
  queuedNew: number;
  queuedReopened: number;
  launched: number;
  donePr: number;
  endedEmpty: number;
  endedOther: number;
  closedResolved: number;
  closedSuperseded: number;
  closedOther: number;
  requeued: number;
  reports: number;
  /** Latest report verdict word (DETECTED/UNVERIFIABLE/…), when any report row carried one. */
  reportDetail: string | null;
  /** Distinct lanes recorded on 'launched' rows, sorted. */
  launchedLanes: string[];
  /** Newest rq-outbox summary enrichment for this key, when a row matched. */
  rq: string | null;
  owner: string | null;
  summary: string | null;
  /** ISO bounds of the key's recorded events; null when none carried a usable timestamp. */
  firstSeen: string | null;
  lastSeen: string | null;
  /** Sorted distinct UTC days (YYYY-MM-DD) the key saw any event / queued / EMPTY-ended / reopened. */
  days: string[];
  queuedDays: string[];
  emptyDays: string[];
  reopenedDays: string[];
}

/** One (kind, class) emit candidate: the class's recorded tallies plus the keys that drive the prompt. */
export interface SelfAwareWorkCell {
  cls: SelfAwareWorkClass;
  keys: number;
  queuedNew: number;
  queuedReopened: number;
  launched: number;
  donePr: number;
  endedEmpty: number;
  endedOther: number;
  closedResolved: number;
  closedSuperseded: number;
  closedOther: number;
  requeued: number;
  reports: number;
  /** Keys with minted work (queued or requeued) and zero 'launched' rows. */
  neverLaunchedKeys: number;
  /** Minted events across the never-launched keys. */
  neverLaunchedQueued: number;
  /** Keys recording at least one 'ended EMPTY' / 'queued reopened' row. */
  emptyKeys: number;
  churnKeys: number;
  /** Distinct UTC days each signal spans inside the window. */
  emptyDays: number;
  churnDays: number;
  unlaunchedDays: number;
  launchedLanes: string[];
  /** Up to MAX_PROMPT_KEYS keys leading the class's reopened tally. */
  topReopened: SelfAwareWorkKey[];
  /** Up to MAX_PROMPT_KEYS keys leading the class's EMPTY tally. */
  topEmpty: SelfAwareWorkKey[];
  /** Up to MAX_PROMPT_KEYS never-launched keys leading the class's minted tally. */
  unlaunchedSample: SelfAwareWorkKey[];
  firstSeen: string | null;
  lastSeen: string | null;
  /** True when the lane journal's bounded tail cut older rows: counts are a lower bound. */
  lowerBound: boolean;
}

/** The emit kinds; each is its own backlog item per class. */
export type SelfAwareWorkKind = 'empty-outcome' | 'churn' | 'unlaunched';

/** The repository name both vocabularies record: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

/** Ledger-recorded text is unbounded; scrub secrets, flatten to one line and cap. */
function fieldText(value: string, max: number): string {
  return scrubSecrets(value).replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, max);
}

const textOrNull = (v: unknown, max = MAX_FIELD_CHARS): string | null =>
  typeof v === 'string' && v.trim() !== '' ? fieldText(v, max) : null;

const utcDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

/** incident_lane.slug's transform on a raw detector key, without the hash suffix — the outbox join form. */
function outboxSlug(raw: string): string {
  return raw.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

/** The lane key's slug: the writer appends '-' + sha256(raw)[:8] to the 55-char-truncated slug. */
function laneSlug(key: string): string {
  return key.trim().toLowerCase().replace(LANE_KEY_HASH, '');
}

/** The (class) a lane key's prefix folds into; the key's own slug keeps the specific incident named. */
function workClass(key: string): SelfAwareWorkClass {
  const k = key.trim().toLowerCase();
  if (k.startsWith('d-')) return 'lane-stall';
  if (k.startsWith('b-exit-')) return 'launchd-exit';
  if (k.startsWith('b-runs-')) return 'launchd-runs';
  if (k.startsWith('b-')) return 'launchd';
  if (k.startsWith('e-')) return 'host-load';
  if (k.startsWith('a-')) return 'release-draft';
  if (k.startsWith('g-')) return 'release-autorun';
  if (k.startsWith('c-')) return 'install-hash';
  if (k.startsWith('m-')) return 'mergedrop';
  return 'other';
}

/**
 * Pure: validate one parsed incident-lane.jsonl line as a work-lifecycle
 * row. The discriminator is the writer's own schema — an `event` in the
 * recorded vocabulary plus a non-empty `key` and a parseable in-window
 * `ts` — so malformed lines and foreign rows return null, never a guess.
 */
export function parseSelfAwareWorkRow(value: unknown, cutoffMs: number, nowMs: number): SelfAwareWorkEvent | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  const event = row['event'];
  if (typeof event !== 'string' || !WORK_EVENTS.has(event)) return null;
  const key = row['key'];
  if (typeof key !== 'string' || key.trim() === '') return null;
  const atMs = parseLedgerTs(row['ts']);
  if (atMs === null || atMs < cutoffMs || atMs > nowMs) return null;
  const keyText = fieldText(key.trim(), MAX_FIELD_CHARS);
  if (keyText === '') return null;
  const detail = typeof row['detail'] === 'string' ? fieldText(row['detail'], MAX_FIELD_CHARS) : '';
  return { event: event as SelfAwareWorkEvent['event'], key: keyText, detail, atMs };
}

/**
 * Pure: parse one incident-lane.jsonl file's text into validated
 * work-lifecycle events plus the count of lines that were not on-contract
 * rows (malformed JSON, unknown events, untimestamped or out-of-window
 * lines — all skipped, never guessed).
 */
export function parseSelfAwareWorkJournal(text: string, cutoffMs: number, nowMs: number): { events: SelfAwareWorkEvent[]; invalidRows: number } {
  const events: SelfAwareWorkEvent[] = [];
  let invalidRows = 0;
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let value: unknown;
    try { value = JSON.parse(line); } catch { invalidRows++; continue; }
    const event = parseSelfAwareWorkRow(value, cutoffMs, nowMs);
    if (event === null) { invalidRows++; continue; }
    events.push(event);
  }
  return { events, invalidRows };
}

/**
 * Pure: validate one parsed rq-outbox.jsonl line as an enrichment row.
 * The outbox is written once per detector open, so no window cutoff
 * applies — the newest row per slug is the incident's latest recorded
 * ask. Rows without a usable key or ts return null.
 */
export function parseSelfAwareOutboxRow(value: unknown, nowMs: number): SelfAwareOutboxEntry | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  const key = row['key'];
  if (typeof key !== 'string' || key.trim() === '') return null;
  const atMs = parseLedgerTs(row['ts']);
  if (atMs === null || atMs > nowMs) return null;
  const keyText = fieldText(key.trim(), MAX_FIELD_CHARS);
  const slug = outboxSlug(keyText).slice(0, OUTBOX_SLUG_CHARS).replace(/-+$/g, '');
  if (keyText === '' || slug === '') return null;
  return {
    slug,
    key: keyText,
    rq: textOrNull(row['rq'], 80),
    owner: textOrNull(row['owner'], 60),
    summary: textOrNull(row['summary']),
    atMs,
  };
}

/**
 * Pure: parse one rq-outbox.jsonl file's text into validated entries.
 * Duplicate slugs keep the newest row (the incident's latest recorded
 * ask); malformed lines are skipped, never guessed.
 */
export function parseSelfAwareOutboxJournal(text: string, nowMs: number): { entries: SelfAwareOutboxEntry[]; invalidRows: number } {
  const bySlug = new Map<string, SelfAwareOutboxEntry>();
  let invalidRows = 0;
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let value: unknown;
    try { value = JSON.parse(line); } catch { invalidRows++; continue; }
    const entry = parseSelfAwareOutboxRow(value, nowMs);
    if (entry === null) { invalidRows++; continue; }
    const prev = bySlug.get(entry.slug);
    if (prev === undefined || entry.atMs >= prev.atMs) bySlug.set(entry.slug, entry);
  }
  return { entries: [...bySlug.values()], invalidRows };
}

interface KeyAcc {
  cls: SelfAwareWorkClass;
  key: string;
  slug: string;
  queuedNew: number;
  queuedReopened: number;
  launched: number;
  donePr: number;
  endedEmpty: number;
  endedOther: number;
  closedResolved: number;
  closedSuperseded: number;
  closedOther: number;
  requeued: number;
  reports: number;
  reportDetail: string | null;
  launchedLanes: Set<string>;
  firstMs: number | null;
  lastMs: number | null;
  days: Set<string>;
  queuedDays: Set<string>;
  emptyDays: Set<string>;
  reopenedDays: Set<string>;
}

const sortedDays = (s: Set<string>): string[] => [...s].sort();

/**
 * Pure: fold validated incident-lane events into per-key lifecycle
 * records. Events are processed in timestamp order; each row's own
 * event+detail vocabulary drives the tallies — 'queued' splits
 * reopened/new, 'ended' splits EMPTY/other, 'closed' splits
 * resolved/superseded/other, 'done' counts RESULT PR rows, 'report'
 * keeps the latest verdict word. The optional outbox index (slug →
 * newest entry) attaches each key's latest recorded ask as enrichment;
 * unmatched keys simply carry nulls.
 */
export function foldSelfAwareWorkKeys(
  events: readonly SelfAwareWorkEvent[],
  outbox: ReadonlyMap<string, SelfAwareOutboxEntry> = new Map(),
): SelfAwareWorkKey[] {
  const order = [...events].sort((a, b) => a.atMs - b.atMs || a.key.localeCompare(b.key));
  const keys = new Map<string, KeyAcc>();
  for (const e of order) {
    let acc = keys.get(e.key);
    if (acc === undefined) {
      acc = {
        cls: workClass(e.key), key: e.key, slug: laneSlug(e.key),
        queuedNew: 0, queuedReopened: 0, launched: 0, donePr: 0,
        endedEmpty: 0, endedOther: 0,
        closedResolved: 0, closedSuperseded: 0, closedOther: 0,
        requeued: 0, reports: 0, reportDetail: null,
        launchedLanes: new Set(), firstMs: null, lastMs: null,
        days: new Set(), queuedDays: new Set(), emptyDays: new Set(), reopenedDays: new Set(),
      };
      keys.set(e.key, acc);
    }
    acc.firstMs = acc.firstMs === null ? e.atMs : Math.min(acc.firstMs, e.atMs);
    acc.lastMs = acc.lastMs === null ? e.atMs : Math.max(acc.lastMs, e.atMs);
    const day = utcDay(e.atMs);
    acc.days.add(day);
    if (e.event === 'queued') {
      if (e.detail === 'reopened') { acc.queuedReopened += 1; acc.reopenedDays.add(day); }
      else acc.queuedNew += 1;
      acc.queuedDays.add(day);
    } else if (e.event === 'requeued') {
      acc.requeued += 1;
      acc.queuedDays.add(day);
    } else if (e.event === 'launched') {
      acc.launched += 1;
      if (e.detail !== '') acc.launchedLanes.add(e.detail);
    } else if (e.event === 'done') {
      if (e.detail === 'pr') acc.donePr += 1;
    } else if (e.event === 'ended') {
      if (e.detail === 'EMPTY') { acc.endedEmpty += 1; acc.emptyDays.add(day); }
      else acc.endedOther += 1;
    } else if (e.event === 'closed') {
      if (e.detail === 'superseded') acc.closedSuperseded += 1;
      else if (e.detail === 'resolved') acc.closedResolved += 1;
      else acc.closedOther += 1;
    } else if (e.event === 'report') {
      acc.reports += 1;
      if (e.detail !== '') acc.reportDetail = e.detail;
    }
  }
  return [...keys.values()].map((acc) => {
    const ob = outbox.get(acc.slug);
    return {
      cls: acc.cls,
      key: acc.key,
      slug: acc.slug,
      queuedNew: acc.queuedNew,
      queuedReopened: acc.queuedReopened,
      launched: acc.launched,
      donePr: acc.donePr,
      endedEmpty: acc.endedEmpty,
      endedOther: acc.endedOther,
      closedResolved: acc.closedResolved,
      closedSuperseded: acc.closedSuperseded,
      closedOther: acc.closedOther,
      requeued: acc.requeued,
      reports: acc.reports,
      reportDetail: acc.reportDetail,
      launchedLanes: [...acc.launchedLanes].sort(),
      rq: ob?.rq ?? null,
      owner: ob?.owner ?? null,
      summary: ob?.summary ?? null,
      firstSeen: acc.firstMs === null ? null : new Date(acc.firstMs).toISOString(),
      lastSeen: acc.lastMs === null ? null : new Date(acc.lastMs).toISOString(),
      days: sortedDays(acc.days),
      queuedDays: sortedDays(acc.queuedDays),
      emptyDays: sortedDays(acc.emptyDays),
      reopenedDays: sortedDays(acc.reopenedDays),
    } satisfies SelfAwareWorkKey;
  }).sort((a, b) => a.cls.localeCompare(b.cls) || a.key.localeCompare(b.key));
}

const unionDays = (sets: readonly string[][]): Set<string> => {
  const u = new Set<string>();
  for (const days of sets) for (const d of days) u.add(d);
  return u;
};

/**
 * Pure: aggregate per-key lifecycle records into per-class cells with
 * every recorded tally. Never-launched keys are those with minted work
 * (queued or requeued events) and zero 'launched' rows; each signal's
 * day span is the union of its member keys' own day sets, so the emit
 * bars measure real recurrence, never a summed approximation.
 */
export function foldSelfAwareWorkCells(keys: readonly SelfAwareWorkKey[]): SelfAwareWorkCell[] {
  const byClass = new Map<SelfAwareWorkClass, SelfAwareWorkKey[]>();
  for (const k of keys) {
    const list = byClass.get(k.cls) ?? [];
    list.push(k);
    byClass.set(k.cls, list);
  }
  const cells: SelfAwareWorkCell[] = [];
  for (const [cls, members] of byClass) {
    const neverLaunched = members.filter((k) => k.launched === 0 && k.queuedNew + k.queuedReopened + k.requeued > 0);
    const top = (pick: (k: SelfAwareWorkKey) => number): SelfAwareWorkKey[] =>
      members.filter((k) => pick(k) > 0).sort((a, b) => pick(b) - pick(a) || a.key.localeCompare(b.key)).slice(0, MAX_PROMPT_KEYS);
    const lanes = new Set<string>();
    for (const k of members) for (const l of k.launchedLanes) lanes.add(l);
    const seen = members.map((k) => k.lastSeen).filter((s): s is string => s !== null).sort();
    const first = members.map((k) => k.firstSeen).filter((s): s is string => s !== null).sort();
    cells.push({
      cls,
      keys: members.length,
      queuedNew: members.reduce((n, k) => n + k.queuedNew, 0),
      queuedReopened: members.reduce((n, k) => n + k.queuedReopened, 0),
      launched: members.reduce((n, k) => n + k.launched, 0),
      donePr: members.reduce((n, k) => n + k.donePr, 0),
      endedEmpty: members.reduce((n, k) => n + k.endedEmpty, 0),
      endedOther: members.reduce((n, k) => n + k.endedOther, 0),
      closedResolved: members.reduce((n, k) => n + k.closedResolved, 0),
      closedSuperseded: members.reduce((n, k) => n + k.closedSuperseded, 0),
      closedOther: members.reduce((n, k) => n + k.closedOther, 0),
      requeued: members.reduce((n, k) => n + k.requeued, 0),
      reports: members.reduce((n, k) => n + k.reports, 0),
      neverLaunchedKeys: neverLaunched.length,
      neverLaunchedQueued: neverLaunched.reduce((n, k) => n + k.queuedNew + k.queuedReopened + k.requeued, 0),
      emptyKeys: members.filter((k) => k.endedEmpty > 0).length,
      churnKeys: members.filter((k) => k.queuedReopened > 0).length,
      emptyDays: unionDays(members.map((k) => k.emptyDays)).size,
      churnDays: unionDays(members.map((k) => k.reopenedDays)).size,
      unlaunchedDays: unionDays(neverLaunched.map((k) => k.queuedDays)).size,
      launchedLanes: [...lanes].sort(),
      topReopened: top((k) => k.queuedReopened),
      topEmpty: top((k) => k.endedEmpty),
      unlaunchedSample: neverLaunched.sort((a, b) => (b.queuedNew + b.queuedReopened + b.requeued) - (a.queuedNew + a.queuedReopened + a.requeued) || a.key.localeCompare(b.key)).slice(0, MAX_PROMPT_KEYS),
      firstSeen: first[0] ?? null,
      lastSeen: seen[seen.length - 1] ?? null,
      lowerBound: false,
    });
  }
  return cells.sort((a, b) => a.cls.localeCompare(b.cls));
}

const NO_CHANGE = 'If the window has rolled forward, the pattern was a one-off burst the fleet recovered from, the EMPTY finishes were agents correctly reporting nothing in this repository to change for ops-side incidents, the minted work already lands through another path (phm autofix per-incident fixers), or the causes are owner-only or pinned ops machinery (credentials, billing, host load, Security GATES v3 files under contrib/mac and ~/.ashlr-runs/bin, the self_aware.py detector and incident_lane.py minting pass themselves) — report no-change and name the evidence.';

/** The evidence pointers every prompt shares; both journals and their consumers are named so the session can reproduce the fold. */
const EVIDENCE = 'The evidence is <runs>/ledger/incident-lane.jsonl — the INCIDENT-LANE-1 pass\'s append-only work-lifecycle journal (one row per queued/launched/done/ended/closed/requeued/report event per incident key; detail carries the launch lane, the RESULT word, the close reason or the report verdict), one bounded tail read — joined to <runs>/ledger/rq-outbox.jsonl, the same detector\'s per-incident RQ outbox rows (rq id, owner, bus_file, summary, evidence) naming what each minted item was asked to fix, and to <runs>/ledger/incidents.jsonl for the detector episodes themselves. `phm autofix` consumes the INCIDENT-<key>.md bus files for per-incident fixes; this fold is the work-outcome view those fixes never aggregate.';

/** What this repository owns versus the pinned ops machinery — shared by every prompt. */
const OWNERSHIP = 'The detector, the INCIDENT-LANE-1 minting pass, its pinned prompt templates, the launchd/host machinery the incidents name and the lanes\' ops configuration are pinned ops machinery outside this repository (self_aware.py and incident_lane.py under ~/.ashlr-runs/bin, Security-reviewed, never edited live). What this repository owns is everything the minted work could actually change: the queue, admission, lane supply and dispatch code in src/core that decides whether and where incident jobs launch, the fleet\'s own work-spec and outcome recording, and every TS-side reader of this evidence.';

function seenText(cell: SelfAwareWorkCell): string {
  if (cell.firstSeen === null || cell.lastSeen === null) return '';
  return cell.firstSeen === cell.lastSeen
    ? ` Recorded ${cell.firstSeen}.`
    : ` Recorded ${cell.firstSeen} through ${cell.lastSeen}.`;
}

function boundText(cell: SelfAwareWorkCell): string {
  return cell.lowerBound ? ' The lane journal tail was truncated, so these counts are a lower bound.' : '';
}

/** '<key> (<n> <noun>s, "<summary>") [<rq>]' lines for the keys that lead a tally, capped at MAX_PROMPT_KEYS. */
function keyLines(keys: readonly SelfAwareWorkKey[], count: (k: SelfAwareWorkKey) => number, noun: string): string {
  if (keys.length === 0) return 'none recorded';
  return keys.map((k) => {
    const n = count(k);
    const summary = k.summary === null ? '' : `, "${k.summary}"`;
    const rq = k.rq === null ? '' : ` [${k.rq}]`;
    return `${k.key} (${n} ${noun}${n === 1 ? '' : 's'}${summary}${rq})`;
  }).join('; ');
}

function talliesText(cell: SelfAwareWorkCell): string {
  const lanes = cell.launchedLanes.length === 0 ? 'unknown' : cell.launchedLanes.join(', ');
  return `Tallies inside the window: ${cell.keys} incident key(s), queued new=${cell.queuedNew}, queued reopened=${cell.queuedReopened}, launched=${cell.launched} (lanes: ${lanes}), done PR=${cell.donePr}, ended EMPTY=${cell.endedEmpty}, ended other=${cell.endedOther}, requeued=${cell.requeued}, closed resolved=${cell.closedResolved}, closed superseded=${cell.closedSuperseded}, closed other=${cell.closedOther}, reports=${cell.reports}.`;
}

function emptyOutcomePrompt(cell: SelfAwareWorkCell): string {
  return [
    `Phantom's INCIDENT-LANE work for '${cell.cls}' incidents keeps finishing EMPTY — ${cell.endedEmpty} launched job(s) ended with a RESULT EMPTY across ${cell.emptyKeys} incident key(s) inside the window, the self-improvement work this backlog exists for.`,
    '',
    `The lane journal records one 'ended' row per finished incident job with detail = the RESULT word: EMPTY is the fleet's empty-finish signal (the run produced nothing), any other detail is a different recorded outcome, and an empty detail means the result line never parsed. Leading EMPTY keys: ${keyLines(cell.topEmpty, (k) => k.endedEmpty, 'EMPTY ending')}.${seenText(cell)}${boundText(cell)}`,
    '',
    talliesText(cell),
    '',
    EVIDENCE,
    '',
    OWNERSHIP,
    '',
    `Find whether EMPTY is the designed answer or a spec gap: join metrics/jobs.jsonl for the INC-<key> launches in the same window and read what the pinned incident-prompt templates actually ask — per the lane's own spec an incident job's prompt carries only the key (and verdict for report-only prefixes), so the agent must self-serve the INCIDENT bus file and ledger; for ops-side incident classes (host load outside dispatchd, launchd exits, release holds) an EMPTY finish may be the correct 'nothing in this repo to change' answer, in which case the detector should stop minting repo work for them or the outcome should record a diagnose-only result instead of EMPTY; where the incident names a repo-owned subsystem, check whether the minted work points agents at evidence this repository owns. Fix what lives here; if the cause is ops-pinned machinery, host state or owner-only — report no-change and name the evidence. ${NO_CHANGE}`,
  ].join('\n');
}

function churnPrompt(cell: SelfAwareWorkCell): string {
  return [
    `Phantom's self-aware detector keeps re-minting work for '${cell.cls}' incidents — ${cell.queuedReopened} 'queued reopened' rows across ${cell.churnKeys} incident key(s) inside the window, the self-improvement work this backlog exists for.`,
    '',
    `Each 'queued reopened' row records a NEW detector episode re-minting the incident's work after its record reached a terminal state (ended, done, report or closed); ${cell.closedResolved} 'closed resolved' rows closed still-queued work when episodes resolved. Leading re-churn keys: ${keyLines(cell.topReopened, (k) => k.queuedReopened, 'reopen')}.${seenText(cell)}${boundText(cell)}`,
    '',
    talliesText(cell),
    '',
    EVIDENCE,
    '',
    OWNERSHIP,
    '',
    `Find why the minted work never holds: join <runs>/ledger/incidents.jsonl for the same keys' open/resolved episodes — if opens and reopens move together the measured condition never clears and the fix target is whatever the detector watches (mostly ops-pinned machinery); if work closes 'resolved' while the detector immediately reopens the same key, the close semantics or the fix's effect is wrong; and because the lane pass runs a bounded queue (few slots, oldest-opened first) chronic reopeners can starve transient incidents of launches — a demand signal this repository's queue and fleet code can weigh even though the minting order itself is ops-pinned. Fix what lives here; if the cause is ops-pinned machinery, host state or owner-only — report no-change and name the evidence. ${NO_CHANGE}`,
  ].join('\n');
}

function unlaunchedPrompt(cell: SelfAwareWorkCell): string {
  return [
    `Phantom's self-aware detector minted work for '${cell.cls}' incidents that no lane ever launched — ${cell.neverLaunchedKeys} incident key(s) queued ${cell.neverLaunchedQueued} work item(s) across ${cell.unlaunchedDays} day(s) inside the window with zero 'launched' rows, the self-improvement work this backlog exists for.`,
    '',
    `Minted-but-unlaunched keys: ${keyLines(cell.unlaunchedSample, (k) => k.queuedNew + k.queuedReopened + k.requeued, 'minted item')}.${seenText(cell)}${boundText(cell)}`,
    '',
    talliesText(cell),
    '',
    EVIDENCE,
    '',
    OWNERSHIP,
    '',
    `Find whether these incident classes should mint repo work at all: read the queued items' summaries in <runs>/ledger/rq-outbox.jsonl — release-draft and release-autorun incidents name ops-side release machinery (attest runs, audit holds, cadence limits, draft supersession) a repo agent cannot move, and the bounded incident queue (oldest-opened first, few concurrent slots, per-key launch caps) lets chronic reopeners starve transient incidents; if the minted prompts ask for repo diffs the incidents cannot produce, the fix is ops-side (stop minting, reclassify the outcome, or re-order the queue), while lane-side causes — queue starvation, admission holds, tier or lane mismatch — live in src/core/queue and src/core/fleet. Fix what lives here; if the cause is ops-pinned machinery, host state or owner-only — report no-change and name the evidence. ${NO_CHANGE}`,
  ].join('\n');
}

const TITLES: Record<SelfAwareWorkKind, (cell: SelfAwareWorkCell) => string> = {
  'empty-outcome': (c) => `Self-aware incident work for '${c.cls}' keeps finishing EMPTY`,
  'churn': (c) => `Self-aware detector keeps re-minting '${c.cls}' incident work`,
  'unlaunched': (c) => `Self-aware minted '${c.cls}' incident work never launches`,
};

const PROMPTS: Record<SelfAwareWorkKind, (cell: SelfAwareWorkCell) => string> = {
  'empty-outcome': emptyOutcomePrompt,
  'churn': churnPrompt,
  'unlaunched': unlaunchedPrompt,
};

/** The emit bars, in item order: EMPTY outcomes first, then re-mint churn, then never-launched minted work. */
const BARS: readonly { kind: SelfAwareWorkKind; emits: (c: SelfAwareWorkCell) => boolean; rank: (c: SelfAwareWorkCell) => number }[] = [
  { kind: 'empty-outcome', emits: (c) => c.endedEmpty >= SELF_AWARE_WORK_EMPTY_MIN && c.emptyDays >= SELF_AWARE_WORK_MIN_DAYS, rank: (c) => c.endedEmpty },
  { kind: 'churn', emits: (c) => c.queuedReopened >= SELF_AWARE_WORK_CHURN_MIN && c.churnDays >= SELF_AWARE_WORK_MIN_DAYS, rank: (c) => c.queuedReopened },
  { kind: 'unlaunched', emits: (c) => c.neverLaunchedKeys >= SELF_AWARE_WORK_UNLAUNCHED_MIN && c.unlaunchedDays >= SELF_AWARE_WORK_MIN_DAYS, rank: (c) => c.neverLaunchedKeys },
];

function selfAwareWorkItem(kind: SelfAwareWorkKind, cell: SelfAwareWorkCell, repo: string): CloudBacklogItem {
  const id = `fleet-self-aware-work-${createHash('sha256').update(`self-aware-work:${kind}:${cell.cls}`).digest('hex').slice(0, 16)}`;
  return {
    id,
    title: TITLES[kind](cell).slice(0, MAX_TITLE_CHARS),
    prompt: PROMPTS[kind](cell),
    area: 'self-aware-work',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for the self-aware incident work journals' recurring
 * (kind, class) cells. Total: any read or fold failure yields no items
 * rather than throwing into discovery.
 */
export async function selfAwareWorkBacklogItems(opts: SelfAwareWorkItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const home = opts.homeDir ?? homedir();
    // Same precedence the detector's own readers apply: explicit dir,
    // then a non-empty ASHLR_RUNS_DIR, then ~/.ashlr-runs.
    const envRuns = process.env['ASHLR_RUNS_DIR']?.trim();
    const runsDir = opts.runsDir ?? (envRuns !== undefined && envRuns !== '' ? envRuns : join(home, '.ashlr-runs'));
    const nowMs = (opts.now ?? new Date()).getTime();
    const cutoffMs = nowMs - (opts.windowHours ?? SELF_AWARE_WORK_WINDOW_HOURS) * 3_600_000;
    const laneTail = await readLedgerTail(join(runsDir, 'ledger', INCIDENT_LANE_FILE), INCIDENT_LANE_TAIL_BYTES);
    if (laneTail.state !== 'read') return [];
    const { events } = parseSelfAwareWorkJournal(laneTail.text, cutoffMs, nowMs);
    if (events.length === 0) return [];
    // The outbox is enrichment only: a missing or unreadable journal
    // drops summaries, never counts.
    const outbox = new Map<string, SelfAwareOutboxEntry>();
    const outboxTail = await readLedgerTail(join(runsDir, 'ledger', RQ_OUTBOX_FILE), RQ_OUTBOX_TAIL_BYTES);
    if (outboxTail.state === 'read') {
      for (const entry of parseSelfAwareOutboxJournal(outboxTail.text, nowMs).entries) outbox.set(entry.slug, entry);
    }
    const keys = foldSelfAwareWorkKeys(events, outbox);
    if (keys.length === 0) return [];
    const candidates: { kind: SelfAwareWorkKind; cell: SelfAwareWorkCell; rank: number }[] = [];
    for (const cell of foldSelfAwareWorkCells(keys)) {
      const stamped = { ...cell, lowerBound: laneTail.truncated === true };
      for (const bar of BARS) {
        if (bar.emits(stamped)) candidates.push({ kind: bar.kind, cell: stamped, rank: bar.rank(stamped) });
      }
    }
    candidates.sort((a, b) =>
      BARS.findIndex((x) => x.kind === a.kind) - BARS.findIndex((x) => x.kind === b.kind)
      || b.rank - a.rank || a.cell.cls.localeCompare(b.cell.cls));
    const limit = Math.max(1, Math.min(opts.limit ?? SELF_AWARE_WORK_MAX_ITEMS, SELF_AWARE_WORK_ITEM_HARD_MAX));
    return candidates.slice(0, limit).map((c) => selfAwareWorkItem(c.kind, c.cell, repo));
  } catch {
    return [];
  }
}
