/**
 * dispatchManifestBacklogItems — fold the dispatch-manifest ledger's
 * unplaced-work evidence into the improvement backlog.
 *
 * Why this exists: every concurrent-dispatch tick persists one
 * forensic manifest — buildDispatchManifestEvent +
 * recordDispatchManifest in src/core/daemon/loop.ts append a
 * schemaVersion-1 event to ~/.ashlr/dispatch-manifests/
 * YYYY-MM-DD.jsonl (or $ASHLR_HOME/dispatch-manifests) recording the
 * tick's claimedItemIds, per-item assignments (backend, routeReason,
 * model) and the items planConcurrentDispatch left unassigned under
 * the schema's only unassigned reason, 'no-slots'. Until now the only
 * reader was buildDispatchManifestStatus in src/core/fleet/status.ts,
 * a point-in-time fleet-status render — so work the planner claims
 * tick after tick but never places produced NO downstream trace at
 * all: unassigned items never reach runItem, so they carry no
 * DaemonDispatchTrace, no skipReason and no proposalProduction
 * reason — the sibling daemon-state feeds (tick-health,
 * tick-pass, dispatch-funnel) and the dispatch-production ledger
 * feed are all structurally blind to them. An item stuck behind a
 * candidate filter, a parent-tier deferral or permanent saturation
 * can recur for weeks while every consumer reports a healthy fleet.
 *
 * This feed folds the retained manifests into two cell kinds:
 *
 *   starved-item   — one WorkItem id recorded 'no-slots' unassigned
 *                    in enough distinct manifests across enough
 *                    distinct UTC days, while being assigned less
 *                    often than it is turned away. Repo attribution
 *                    comes from the recorded itemId's own
 *                    `${repo}:${source}:${rest}` shape (the scanner
 *                    id convention src/core/fleet/feedback.ts parses
 *                    the same way); ids that do not parse, or that
 *                    name another repository, never emit — they are
 *                    counted in coverage instead.
 *   unplaced-plans — the fleet-level churn view: more distinct
 *                    claimed items recorded unassigned than the
 *                    window's assignments can absorb, recurring
 *                    across days. Emits only for the fleet's own
 *                    repository (the manifest is this install's
 *                    machinery, the same gate unfed-backlog applies
 *                    to its repo-less journal).
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. The ledger is read once through
 *    readDispatchManifestEventsDetailed with inspectionOnly: true —
 *    no store lock, no permission migration, bounded files/bytes/
 *    rows. A missing directory (no daemon has dispatched here)
 *    yields no items; degraded reads and bounded-tail truncations
 *    fold what was retained and mark every emitted count a lower
 *    bound rather than pretending completeness.
 *  - Manifest-id dedup mirrors summarizeDispatchManifestEvidence:
 *    equal duplicate rows count once, and every row of an id whose
 *    records disagree is excluded and counted — a conflicting
 *    manifest is unknown evidence, never silently picked.
 *  - dryRun manifests are plan simulations, not execution evidence:
 *    they never join a cell and are counted in coverage only.
 *  - The writer bounds each manifest's item arrays at MAX_ITEMS
 *    while counts.* keeps the true totals, so a manifest whose
 *    counts exceed its retained arrays truncated evidence — the
 *    fold detects that per event and marks affected cells
 *    lower-bound.
 *  - 'no-slots' is the schema's ONLY unassigned reason and flattens
 *    the planner's real deferralReasons ('capacity',
 *    'candidate-filter', 'parent-tier' in
 *    src/core/fabric/concurrent-dispatch.ts). The fold reports the
 *    recorded reason verbatim and the prompt names the ambiguity —
 *    it never guesses which deferral applied.
 *  - Privacy: itemIds embed absolute repo paths, and assignment
 *    rows carry canonical repo paths, titles, machine ids and
 *    attempt ids — none of those ever reach a prompt. Cells key on
 *    a sha256 of the itemId; prompts quote counts, days and the
 *    parsed source label only, and name the ledger file so the
 *    session can reproduce the fold itself.
 *  - Dedup is downstream: item ids hash the cell identity (the
 *    starved itemId or the fixed fleet-cell discriminator), never
 *    counts or timestamps, so refreshes re-derive the same ids.
 */

import { createHash } from 'node:crypto';
import type { CloudBacklogItem } from '../cloud/types.js';
import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import { scrubSecrets } from '../util/scrub.js';
import {
  readDispatchManifestEventsDetailed,
  type DispatchManifestEvent,
} from '../fleet/dispatch-manifest.js';

/** Evidence window: one week of dated partitions, matching sibling feeds. */
export const DISPATCH_MANIFEST_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
/** Recurrence bar for a starved item: distinct manifests it was turned away in... */
export const DISPATCH_MANIFEST_MIN_MANIFESTS = 4;
/** ...spanning at least this many distinct UTC days inside the window. */
export const DISPATCH_MANIFEST_MIN_DAYS = 2;
/** Fleet-cell bar: distinct claimed items recorded unassigned inside the window. */
export const DISPATCH_MANIFEST_MIN_ITEMS = 6;
export const DISPATCH_MANIFEST_BACKLOG_MAX_ITEMS = 8;
const DISPATCH_MANIFEST_ITEM_HARD_MAX = 25;
/** Clock skew tolerated for manifests timestamped just past the read instant. */
const DISPATCH_MANIFEST_FUTURE_SKEW_MS = 60_000;
/** Dated partitions are daily; 14 files always covers the 7-day window plus margin. */
const DISPATCH_MANIFEST_MAX_FILES = 14;
const MAX_TITLE_CHARS = 200;
const MAX_SOURCE_CHARS = 40;
/** UTC days quoted inside one prompt before the "+N more" fold. */
const MAX_PROMPT_DAYS = 7;
/** The fleet's own repository label: manifest evidence is this install's machinery. */
const FLEET_REPO_NAME = 'phantom';

export interface DispatchManifestBacklogItemsOptions {
  /** Backlog target in owner/name form; starved-item cells emit only when the item's own repo basename matches its name, the fleet cell only for 'phantom'. */
  repo: string;
  /** Most items one call emits (default DISPATCH_MANIFEST_BACKLOG_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Evidence window in ms (default DISPATCH_MANIFEST_WINDOW_MS). */
  windowMs?: number;
  /** Clock anchoring the window (default: now). */
  now?: Date;
}

/** File-level read tallies every prompt states alongside the per-cell bound note. */
export interface DispatchManifestCoverage {
  /** In-window live (non-dryRun) manifests the fold consumed. */
  manifests: number;
  /** Live manifests that recorded at least one unassigned item. */
  manifestsWithUnassigned: number;
  /** Live manifests whose counts.* totals exceed their retained item arrays (writer bound hit). */
  truncatedManifests: number;
  /** Unassigned rows retained across live manifests. */
  unassignedRecords: number;
  /** Assignment rows retained across live manifests. */
  assignedRecords: number;
  /** Distinct itemIds recorded unassigned, attributed or not. */
  distinctUnassignedItems: number;
  /** Distinct unassigned itemIds excluded from starved-item cells: id did not parse or named another repo. */
  unattributedItems: number;
  /** In-window dryRun manifests excluded as simulation evidence. */
  dryRunManifests: number;
  /** Manifest ids dropped for conflicting duplicate rows. */
  conflictingManifests: number;
  /** Equal duplicate rows collapsed by manifest-id dedup. */
  duplicateRows: number;
  invalidRows: number;
  unreadableFiles: number;
  /** True when the bounded read degraded or stopped early: counts are a lower bound. */
  degraded: boolean;
}

/** One starved work item: recorded 'no-slots' unassigned more often than assigned. */
export interface DispatchManifestStarvedCell {
  kind: 'starved-item';
  /** sha256 of the raw itemId — a correlation handle; the id itself is never emitted. */
  itemKey: string;
  repoName: string;
  /** Parsed WorkItem source label, or 'unparsed' when the id shape did not yield one. */
  source: string;
  /** Distinct manifests the item was recorded unassigned in. */
  unassignedManifests: number;
  /** Distinct manifests the item was recorded assigned in (same window). */
  assignedManifests: number;
  /** Sorted UTC days the unassigned records fall on. */
  days: string[];
  firstSeen: string | null;
  lastSeen: string | null;
  /** True when any contributing manifest truncated its item arrays. */
  lowerBound: boolean;
}

/** The fleet-level churn cell: claimed work turned away faster than placed. */
export interface DispatchManifestFleetCell {
  kind: 'unplaced-plans';
  /** Live manifests that recorded at least one unassigned item. */
  manifests: number;
  /** Live manifests observed inside the window. */
  manifestsObserved: number;
  unassignedRecords: number;
  assignedRecords: number;
  distinctItems: number;
  days: string[];
  firstSeen: string | null;
  lastSeen: string | null;
  lowerBound: boolean;
}

export interface DispatchManifestFold {
  coverage: DispatchManifestCoverage;
  /** Starved-item cells that cleared the recurrence bar, severity-sorted. */
  starved: DispatchManifestStarvedCell[];
  /** The fleet-level unplaced-plans cell, or null when it did not recur enough. */
  fleet: DispatchManifestFleetCell | null;
}

// ---------------------------------------------------------------------------
// Small pure helpers
// ---------------------------------------------------------------------------

/** The repository name both vocabularies record: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

const utcDayOf = (atMs: number): string => new Date(atMs).toISOString().slice(0, 10);

const inWindow = (atMs: number, windowStartMs: number, nowMs: number): boolean =>
  atMs >= windowStartMs && atMs <= nowMs + DISPATCH_MANIFEST_FUTURE_SKEW_MS;

/** Ledger-adjacent text is unbounded; scrub secrets, flatten to one line and cap. */
function fieldText(value: string, max: number): string {
  return scrubSecrets(value).replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, max);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Parse a WorkItem id `${repo}:${source}:${rest}` → {repo, source}.
 *
 * Same convention src/core/fleet/feedback.ts's parseItemId applies:
 * scanner-minted ids lead with the absolute repo path, which contains
 * no ':' on macOS/Linux, so the first two colons delimit repo and
 * source. Returns null when the id does not match — unattributed is
 * honest, guessed is not.
 */
function parseItemId(itemId: string): { repo: string; source: string } | null {
  const first = itemId.indexOf(':');
  if (first <= 0) return null;
  const repo = itemId.slice(0, first);
  const rest = itemId.slice(first + 1);
  const second = rest.indexOf(':');
  if (second <= 0) return null;
  const source = rest.slice(0, second);
  if (repo === '' || source === '') return null;
  return { repo, source };
}

/** The repo path's last segment — the checkout's directory name, lowercased for matching. */
function repoNameOfPath(repo: string): string {
  const trimmed = repo.replace(/[\\/]+$/, '');
  const segment = trimmed.slice(Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\')) + 1);
  return segment.trim().toLowerCase();
}

/**
 * Stable JSON fingerprint for manifest-id dedup: object keys sorted so
 * two serializations of the same record compare equal. Array order
 * stays significant — same rule summarizeDispatchManifestEvidence
 * applies.
 */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const object = value as Record<string, unknown>;
    return `{${Object.keys(object).filter((key) => object[key] !== undefined).sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(object[key])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

interface ManifestRow {
  event: DispatchManifestEvent;
  atMs: number;
  ts: string;
  /** True when counts.* totals exceed the retained item arrays (writer MAX_ITEMS bound hit). */
  truncated: boolean;
}

interface LiveManifestRows {
  rows: ManifestRow[];
  dryRunManifests: number;
  duplicateRows: number;
  conflictingManifests: number;
}

/**
 * Deduplicate read events by manifestId with the summary module's
 * conflict rule, then keep only in-window live manifests. Conflicting
 * ids and out-of-window or dryRun events never join evidence — they
 * are counted, never guessed.
 */
function liveManifestRows(
  events: readonly DispatchManifestEvent[],
  nowMs: number,
  windowMs: number,
): LiveManifestRows {
  const windowStart = nowMs - windowMs;
  const groups = new Map<string, { event: DispatchManifestEvent; fingerprint: string; conflict: boolean }>();
  let duplicateRows = 0;
  let conflictingManifests = 0;
  for (const event of events) {
    if (!isRecord(event) || typeof event.manifestId !== 'string' || event.manifestId === '') continue;
    const fingerprint = canonical(event);
    const existing = groups.get(event.manifestId);
    if (existing) {
      duplicateRows += 1;
      if (existing.fingerprint !== fingerprint) existing.conflict = true;
    } else {
      groups.set(event.manifestId, { event, fingerprint, conflict: false });
    }
  }
  const rows: ManifestRow[] = [];
  let dryRunManifests = 0;
  for (const group of groups.values()) {
    if (group.conflict) { conflictingManifests += 1; continue; }
    const event = group.event;
    const atMs = Date.parse(event.ts);
    if (!Number.isFinite(atMs) || !inWindow(atMs, windowStart, nowMs)) continue;
    if (event.dryRun === true) { dryRunManifests += 1; continue; }
    const counts: Record<string, unknown> = isRecord(event.counts) ? event.counts : {};
    const claimedLength = Array.isArray(event.claimedItemIds) ? event.claimedItemIds.length : 0;
    const unassignedLength = Array.isArray(event.unassigned) ? event.unassigned.length : 0;
    const assignmentsLength = Array.isArray(event.assignments) ? event.assignments.length : 0;
    const truncated =
      (typeof counts['claimed'] === 'number' && counts['claimed'] > claimedLength) ||
      (typeof counts['assigned'] === 'number' && counts['assigned'] > assignmentsLength) ||
      (typeof counts['unassigned'] === 'number' && counts['unassigned'] > unassignedLength);
    rows.push({ event, atMs, ts: event.ts, truncated });
  }
  return { rows, dryRunManifests, duplicateRows, conflictingManifests };
}

// ---------------------------------------------------------------------------
// Pure fold
// ---------------------------------------------------------------------------

/**
 * Fold sanitized manifest events into starved-item and fleet cells.
 * Pure: `events` is the already-read event list; rows outside the
 * window, dryRun manifests, conflicting manifest ids and unparsable
 * timestamps never join evidence — they are counted, never guessed.
 */
export function foldDispatchManifestEvents(
  events: readonly DispatchManifestEvent[],
  opts: { nowMs: number; windowMs?: number; repoName: string },
): DispatchManifestFold {
  const windowMs = opts.windowMs ?? DISPATCH_MANIFEST_WINDOW_MS;
  const live = liveManifestRows(events, opts.nowMs, windowMs);
  const rows = live.rows;

  const coverage: DispatchManifestCoverage = {
    manifests: rows.length,
    manifestsWithUnassigned: 0,
    truncatedManifests: 0,
    unassignedRecords: 0,
    assignedRecords: 0,
    distinctUnassignedItems: 0,
    unattributedItems: 0,
    dryRunManifests: live.dryRunManifests,
    conflictingManifests: live.conflictingManifests,
    duplicateRows: live.duplicateRows,
    invalidRows: 0,
    unreadableFiles: 0,
    degraded: false,
  };

  interface ItemAcc {
    repoName: string;
    source: string;
    unassigned: Map<string, ManifestRow>;
    assigned: Set<string>;
    days: Set<string>;
    firstMs: number;
    lastMs: number;
    lowerBound: boolean;
  }
  const items = new Map<string, ItemAcc>();
  const fleetUnassignedItems = new Set<string>();
  const offTargetItems = new Set<string>();
  const fleetDays = new Set<string>();
  let fleetFirstMs = Infinity;
  let fleetLastMs = -Infinity;
  let fleetLowerBound = false;

  for (const row of rows) {
    const { event, atMs, truncated } = row;
    const day = utcDayOf(atMs);
    const unassigned = Array.isArray(event.unassigned) ? event.unassigned : [];
    const assignments = Array.isArray(event.assignments) ? event.assignments : [];
    if (unassigned.length > 0) {
      coverage.manifestsWithUnassigned += 1;
      fleetDays.add(day);
      fleetFirstMs = Math.min(fleetFirstMs, atMs);
      fleetLastMs = Math.max(fleetLastMs, atMs);
      if (truncated) fleetLowerBound = true;
    }
    if (truncated) coverage.truncatedManifests += 1;
    coverage.unassignedRecords += unassigned.length;
    coverage.assignedRecords += assignments.length;

    const assignedIds = new Set<string>();
    for (const assignment of assignments) {
      if (isRecord(assignment) && typeof assignment['itemId'] === 'string' && assignment['itemId'] !== '') {
        assignedIds.add(assignment['itemId']);
      }
    }

    for (const un of unassigned) {
      if (!isRecord(un) || typeof un['itemId'] !== 'string' || un['itemId'] === '') continue;
      const itemId = un['itemId'];
      fleetUnassignedItems.add(itemId);
      const parsed = parseItemId(itemId);
      const repoName = parsed === null ? '' : repoNameOfPath(parsed.repo);
      if (parsed === null || repoName === '' || repoName !== opts.repoName) {
        // Unparsable ids and other repos' items stay out of the
        // repo-scoped cells — counted distinctly, never guessed into
        // the target repository's evidence.
        offTargetItems.add(itemId);
        continue;
      }
      let acc = items.get(itemId);
      if (acc === undefined) {
        acc = {
          repoName,
          source: fieldText(parsed.source, MAX_SOURCE_CHARS) || 'unparsed',
          unassigned: new Map(),
          assigned: new Set(),
          days: new Set(),
          firstMs: atMs,
          lastMs: atMs,
          lowerBound: false,
        };
        items.set(itemId, acc);
      }
      acc.unassigned.set(event.manifestId, row);
      acc.days.add(day);
      acc.firstMs = Math.min(acc.firstMs, atMs);
      acc.lastMs = Math.max(acc.lastMs, atMs);
      if (truncated) acc.lowerBound = true;
    }

    // Assignment membership is tracked for EVERY parsed target-repo
    // itemId — including items first seen assigned — so an item
    // starving across the window also knows how often it did get
    // placed. Order within the window does not matter.
    for (const itemId of assignedIds) {
      const parsed = parseItemId(itemId);
      if (parsed === null) continue;
      const repoName = repoNameOfPath(parsed.repo);
      if (repoName === '' || repoName !== opts.repoName) continue;
      let acc = items.get(itemId);
      if (acc === undefined) {
        acc = {
          repoName,
          source: fieldText(parsed.source, MAX_SOURCE_CHARS) || 'unparsed',
          unassigned: new Map(),
          assigned: new Set(),
          days: new Set(),
          firstMs: atMs,
          lastMs: atMs,
          lowerBound: false,
        };
        items.set(itemId, acc);
      }
      acc.assigned.add(event.manifestId);
    }
  }

  coverage.distinctUnassignedItems = fleetUnassignedItems.size;
  coverage.unattributedItems = offTargetItems.size;

  const starved: DispatchManifestStarvedCell[] = [];
  for (const [itemId, acc] of items) {
    if (acc.unassigned.size < DISPATCH_MANIFEST_MIN_MANIFESTS) continue;
    if (acc.days.size < DISPATCH_MANIFEST_MIN_DAYS) continue;
    // Turned away more often than placed: assigned manifests must not
    // keep pace with unassigned ones, or this is ordinary queue wait.
    if (acc.assigned.size >= acc.unassigned.size) continue;
    starved.push({
      kind: 'starved-item',
      itemKey: createHash('sha256').update(`dispatch-manifest:unassigned:${itemId}`).digest('hex').slice(0, 16),
      repoName: acc.repoName,
      source: acc.source,
      unassignedManifests: acc.unassigned.size,
      assignedManifests: acc.assigned.size,
      days: [...acc.days].sort(),
      firstSeen: new Date(acc.firstMs).toISOString(),
      lastSeen: new Date(acc.lastMs).toISOString(),
      lowerBound: acc.lowerBound,
    });
  }
  starved.sort((a, b) =>
    (a.assignedManifests === 0 ? 0 : 1) - (b.assignedManifests === 0 ? 0 : 1) ||
    b.unassignedManifests - a.unassignedManifests ||
    b.days.length - a.days.length ||
    a.itemKey.localeCompare(b.itemKey));

  // Fleet cell: chronic churn — the planner turned away a rotating
  // set of distinct claimed items, more records than it placed, on
  // enough days. Per-item cells own persistent single-item starvation;
  // this owns the systemic under-placement view.
  let fleet: DispatchManifestFleetCell | null = null;
  const fleetDaysSorted = [...fleetDays].sort();
  if (
    fleetUnassignedItems.size >= DISPATCH_MANIFEST_MIN_ITEMS &&
    fleetDays.size >= DISPATCH_MANIFEST_MIN_DAYS &&
    coverage.unassignedRecords > coverage.assignedRecords &&
    coverage.manifestsWithUnassigned >= DISPATCH_MANIFEST_MIN_MANIFESTS
  ) {
    fleet = {
      kind: 'unplaced-plans',
      manifests: coverage.manifestsWithUnassigned,
      manifestsObserved: rows.length,
      unassignedRecords: coverage.unassignedRecords,
      assignedRecords: coverage.assignedRecords,
      distinctItems: fleetUnassignedItems.size,
      days: fleetDaysSorted,
      firstSeen: Number.isFinite(fleetFirstMs) ? new Date(fleetFirstMs).toISOString() : null,
      lastSeen: Number.isFinite(fleetLastMs) ? new Date(fleetLastMs).toISOString() : null,
      lowerBound: fleetLowerBound || coverage.truncatedManifests > 0,
    };
  }

  return { coverage, starved, fleet };
}

// ---------------------------------------------------------------------------
// Backlog items
// ---------------------------------------------------------------------------

const EVIDENCE = 'The evidence is ~/.ashlr/dispatch-manifests/YYYY-MM-DD.jsonl (or $ASHLR_HOME/dispatch-manifests when set) — the append-only forensic ledger recordDispatchManifest appends one schemaVersion-1 event per concurrent-dispatch tick, written by the daemon loop in src/core/daemon/loop.ts from planConcurrentDispatch\'s result in src/core/fabric/concurrent-dispatch.ts. Each event records claimedItemIds, per-item assignments (backend, routeReason, model), the items left unassigned under the closed reason \'no-slots\', per-backend slot budgets and counts. readDispatchManifestEventsDetailed in src/core/fleet/dispatch-manifest.ts is the bounded reader; buildDispatchManifestStatus in src/core/fleet/status.ts renders the latest summary point-in-time. Until this feed no consumer folded the ledger across ticks — and unassigned items produce no DaemonDispatchTrace, no skipReason and no proposalProduction reason, so the daemon-state feeds (tick-health, tick-pass, dispatch-funnel) and the dispatch-production ledger feed are all structurally blind to them.';

const NO_CHANGE = 'If the window has rolled forward, the unplaced work was a transient burst an engine fix, a quota reset or a capacity addition already resolved, the starvation traces to designed backpressure (a deliberately deep scored queue where lower-priority items wait by design, daily budget or spend caps, quota walls, kill switch, shadow-observation dispatches running by configuration), the cause is owner-side or pinned ops machinery (credentials, billing, host resources, the installed schedules, the Security-reviewed files under contrib/mac and ~/.ashlr-runs/bin), or this checkout is not the fleet repository the manifests describe — report no-change and name the evidence.';

function daysText(days: readonly string[]): string {
  const shown = days.slice(0, MAX_PROMPT_DAYS).join(', ');
  return days.length > MAX_PROMPT_DAYS ? `${shown} (+${days.length - MAX_PROMPT_DAYS} more)` : shown;
}

function seenText(firstSeen: string | null, lastSeen: string | null): string {
  if (firstSeen === null || lastSeen === null) return '';
  return firstSeen === lastSeen
    ? ` Recorded ${firstSeen}.`
    : ` Recorded ${firstSeen} through ${lastSeen}.`;
}

function boundText(cell: { lowerBound: boolean }, coverage: DispatchManifestCoverage): string {
  const notes: string[] = [];
  if (cell.lowerBound || coverage.degraded) notes.push('a bounded read tail was truncated, a manifest hit the writer\'s item bound or the source read degraded, so these counts are a lower bound');
  if (coverage.truncatedManifests > 0) notes.push(`${coverage.truncatedManifests} manifest(s) recorded more items than the writer retained`);
  if (coverage.conflictingManifests > 0) notes.push(`${coverage.conflictingManifests} manifest id(s) carried conflicting rows and were excluded`);
  if (coverage.invalidRows > 0) notes.push(`${coverage.invalidRows} malformed or off-contract rows dropped`);
  if (coverage.unreadableFiles > 0) notes.push(`${coverage.unreadableFiles} partition file(s) unreadable`);
  return notes.length === 0 ? '' : ` ${notes.join('; ')}.`;
}

function coverageContext(coverage: DispatchManifestCoverage): string {
  return `Inside the same window the ledger retained ${coverage.manifests} live manifest(s), ${coverage.manifestsWithUnassigned} of them recording unplaced work: ${coverage.assignedRecords} assignment row(s) and ${coverage.unassignedRecords} unassigned row(s) covering ${coverage.distinctUnassignedItems} distinct item(s)${coverage.dryRunManifests > 0 ? `, plus ${coverage.dryRunManifests} dry-run manifest(s) excluded as simulation evidence` : ''}.`;
}

function starvedPrompt(cell: DispatchManifestStarvedCell, coverage: DispatchManifestCoverage): string {
  const placement = cell.assignedManifests === 0
    ? 'and was never once assigned inside the window — consistent with a placement filter (candidate-filter or parent-tier deferral) or permanent saturation rather than ordinary queue wait'
    : `against ${cell.assignedManifests} manifest(s) that did place it — turned away more often than placed`;
  return [
    `Phantom's concurrent dispatch planner keeps turning claimed work away — one work item (source '${cell.source}', repo basename '${cell.repoName}') was recorded 'no-slots' unassigned in ${cell.unassignedManifests} distinct manifest(s) across ${cell.days.length} UTC day(s) (${daysText(cell.days)}) ${placement}, the self-improvement work this backlog exists for.`,
    '',
    `Each manifest is one tick's planConcurrentDispatch result: the item sat in the claimed worked set and the planner found no eligible slot for it. 'no-slots' is the ledger's only unassigned reason and flattens the planner's real deferralReasons — 'capacity' (every eligible backend at zero slots), 'candidate-filter' (candidateAllowed rejected every backend with headroom, e.g. a trusted generated repair that requires an editing backend) and 'parent-tier' (a diagnostic reslice whose pre-resolved same-tier preference had no capacity) in src/core/fabric/concurrent-dispatch.ts; the manifest does not record which applied.${seenText(cell.firstSeen, cell.lastSeen)}${boundText(cell, coverage)}`,
    '',
    `The item id is hashed here because WorkItem ids embed absolute repo paths — match itemKey ${cell.itemKey} against sha256('dispatch-manifest:unassigned:' + itemId) when reproducing, or simply re-run the fold: keep live manifests inside the window and tally unassigned itemIds.`,
    '',
    EVIDENCE,
    '',
    coverageContext(coverage),
    '',
    `Check which deferral the item actually hits: read planConcurrentDispatch's deferralReasons and slotsForBackendState/slotsForAvailability in src/core/fabric/concurrent-dispatch.ts against the resource snapshot the tick recorded, effectiveGeneratedRepairCandidateAllowed and isTrustedGeneratedRepairItem/isTrustedDiagnosticResliceItem for the candidate-filter and parent-tier paths, and whether the item's source '${cell.source}' mints shapes the planner cannot place (generated repairs needing an editing backend while only builtin has slots, diagnostic reslices waiting on same-tier capacity). A structurally unplaceable item is a real bug; permanent saturation of a scored queue is designed backpressure — decide which the evidence shows and fix what lives in this repository's src/. ${NO_CHANGE}`,
  ].join('\n');
}

function fleetPrompt(cell: DispatchManifestFleetCell, coverage: DispatchManifestCoverage): string {
  return [
    `Phantom's concurrent dispatch planner is chronically unable to place claimed work — ${cell.unassignedRecords} unassigned record(s) covering ${cell.distinctItems} distinct item(s) against ${cell.assignedRecords} assignment(s) across ${cell.manifests} manifest(s) recording unplaced work on ${cell.days.length} UTC day(s) (${daysText(cell.days)}), the self-improvement work this backlog exists for.`,
    '',
    `Each manifest is one tick's planConcurrentDispatch result; unassigned rows carry the closed reason 'no-slots', which flattens the planner's real deferralReasons ('capacity', 'candidate-filter', 'parent-tier') — the manifest does not record which applied, so the fold reports the aggregate honestly.${seenText(cell.firstSeen, cell.lastSeen)}${boundText(cell, coverage)}`,
    '',
    EVIDENCE,
    '',
    coverageContext(coverage),
    '',
    `This is the churn view — no single item necessarily repeats enough for a starved-item cell, so the planner is turning away a rotating set of claimed work. Check whether workedSet depth routinely exceeds placement capacity by design (a deep scored queue where lower-priority items wait), whether backend availability keeps slot budgets at zero (slotsForBackendState/slotsForAvailability over the resource snapshot's availability buckets), or whether candidate filters (effectiveGeneratedRepairCandidateAllowed, trusted-repair editing-backend requirements, diagnostic-reslice parent-tier deferral) reject items the snapshot says have headroom. Per-item persistent starvation is owned by the starved-item cells; this cell is the systemic under-placement signal. Decide whether the cause lives in this repository's src/ — the planner, the slot governor, the candidate predicates, the gateway routing hints — or is designed backpressure and report no-change. ${NO_CHANGE}`,
  ].join('\n');
}

function starvedItem(cell: DispatchManifestStarvedCell, repo: string, coverage: DispatchManifestCoverage): CloudBacklogItem {
  const id = `dispatch-manifest-${createHash('sha256').update(`dispatch-manifest:starved-item:${cell.itemKey}`).digest('hex').slice(0, 16)}`;
  const title = `Claimed work keeps missing dispatch slots (${cell.source} item)`;
  return {
    id,
    title: title.slice(0, MAX_TITLE_CHARS),
    prompt: starvedPrompt(cell, coverage),
    area: 'dispatch-manifest',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

function fleetItem(cell: DispatchManifestFleetCell, repo: string, coverage: DispatchManifestCoverage): CloudBacklogItem {
  const id = `dispatch-manifest-${createHash('sha256').update('dispatch-manifest:unplaced-plans').digest('hex').slice(0, 16)}`;
  return {
    id,
    title: 'The dispatch planner keeps turning away more claimed work than it places'.slice(0, MAX_TITLE_CHARS),
    prompt: fleetPrompt(cell, coverage),
    area: 'dispatch-manifest',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for the dispatch-manifest ledger's recurring
 * unplaced-work cells. Total: any read or fold failure yields no
 * items rather than throwing into discovery.
 */
export async function dispatchManifestBacklogItems(
  opts: DispatchManifestBacklogItemsOptions,
): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '') return [];
    const targetName = fleetRepoName(repo);
    if (targetName === '') return [];
    const nowMs = (opts.now ?? new Date()).getTime();
    const windowMs = opts.windowMs ?? DISPATCH_MANIFEST_WINDOW_MS;

    const read = readDispatchManifestEventsDetailed({
      inspectionOnly: true,
      maxFiles: DISPATCH_MANIFEST_MAX_FILES,
    });
    if (read.sourceState === 'missing') return [];

    const fold = foldDispatchManifestEvents(read.events, { nowMs, windowMs, repoName: targetName });
    fold.coverage.invalidRows = read.invalidRows;
    fold.coverage.unreadableFiles = read.unreadableFiles;
    fold.coverage.degraded = read.sourceState === 'degraded' || !read.complete;

    const candidates: CloudBacklogItem[] = [];
    // Starved-item cells are repo-scoped by the itemId's own recorded
    // repo basename; the fleet cell is phantom machinery and emits
    // only for the fleet repository target.
    for (const cell of fold.starved) {
      candidates.push(starvedItem(cell, repo, fold.coverage));
    }
    if (fold.fleet !== null && targetName === FLEET_REPO_NAME) {
      candidates.push(fleetItem(fold.fleet, repo, fold.coverage));
    }
    if (candidates.length === 0) return [];

    const limit = Math.max(1, Math.min(opts.limit ?? DISPATCH_MANIFEST_BACKLOG_MAX_ITEMS, DISPATCH_MANIFEST_ITEM_HARD_MAX));
    return candidates.slice(0, limit);
  } catch {
    return [];
  }
}
