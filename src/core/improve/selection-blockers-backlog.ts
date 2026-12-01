/**
 * Queue-selection blocker evidence → self-improvement backlog items.
 *
 * Every daemon tick that reaches the claim stage with a non-empty
 * backlog records one `daemon:selection` agent action
 * (recordQueueSelectionAgentAction in src/core/daemon/loop.ts) whose
 * `counts` carry the selection gates' per-tick tallies:
 *
 *   - backlogItems — work items visible to selection (drain-filtered
 *     on drain ticks);
 *   - eligibleItems — items passing the pending-proposal, cooldown and
 *     route gates;
 *   - pendingBlocked — items already covered by a PENDING proposal
 *     (the dedupe gate);
 *   - cooldownBlocked — items inside a generated-repair cooldown,
 *     including the attempt-cap-parked subset;
 *   - attemptCapBlocked — the cooldownBlocked subset parked for good
 *     (the item's recorded attempt count exceeded its cap — permanent
 *     until the cap policy or the item's evidence changes, never a
 *     time-based retry);
 *   - routeBlocked — items with no feasible claim route;
 *   - fastRepairCooldown — trusted generated repairs whose effective
 *     cooldown is shorter than the base while recovery is healthy
 *     (a designed acceleration marker, context only);
 *   - rawSelectCount/selectCount — the pre- and post-cap selection
 *     targets;
 *   - selected/claimed — items selected and items the atomic
 *     claimItemsByLane claim returned (the writer sets selected =
 *     workedSet, so the two counts are the same measured set).
 *
 * The row's outcome is the claim verdict: 'ok' when the claim
 * returned work, 'blocked' when eligibleItems > 0 yet claimed 0 —
 * eligible work the atomic claim refused (lease contention, claim
 * cooldown policies, per-lane quotas) — and 'skipped' when
 * eligibleItems = 0 — every visible item gated. Until now the
 * agent-action ledger's only recurrence fold (agent-actions-backlog)
 * reads 'failed'/'unknown' outcomes alone, so these per-tick gate
 * tallies — the fleet's own record of WHY visible work does not
 * dispatch — never became work. A backlog that sits gated for weeks,
 * a claim path that keeps refusing eligible work, or an
 * attempt-cap-parked set that keeps growing was invisible as a
 * pattern: each tick's row looked like one more normal selection.
 *
 * selectionBlockersBacklogItems carries the same journal into
 * discoverBacklog, so `phm improve discover` and the scheduler's
 * autoDiscover queue it exactly like the sibling agent-action,
 * daemon-tick and dispatch-funnel feeds beside it.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. Only date-named partitions inside the evidence window
 *    are read, each once through readLedgerTail's bounded no-follow
 *    tail; nothing is written and no lock, process or network is
 *    touched. A missing directory or an unreadable partition yields
 *    no items while the rest still fold — unknown stays unknown,
 *    never a guessed tally — and a truncated tail folds the retained
 *    rows with the prompts stating the counts as lower bounds.
 *  - Rows count only under the writer's contract: schemaVersion 1 or
 *    2, a parseable `ts`, actor 'daemon', kind 'selection', action
 *    'daemon:selection', an outcome inside the writer's closed
 *    vocabulary, a bounded reason and tags, and a `counts` object
 *    whose consumed keys are finite non-negative numbers. backlogItems
 *    and eligibleItems are required — the gating math needs both —
 *    while the blocker and flow keys read as unrecorded when absent
 *    (legacy rows predate attemptCapBlocked's count-key admission, so
 *    its absence is coverage, never a zero claim). Malformed lines
 *    are counted, never guessed.
 *  - Dry-run selections never count. recordQueueSelectionAgentAction
 *    runs before the tick's dry-run early return, so `phm daemon start
 *    --dry-run` simulations land in the same journal tagged 'dry-run'
 *    with reason 'dry-run' — a manual plan check is not fleet cadence
 *    evidence. Rows carrying either marker are excluded before any
 *    tally.
 *  - Blocker tallies overlap by construction: an item pending a
 *    proposal AND inside a cooldown counts in both pendingBlocked and
 *    cooldownBlocked, and attemptCapBlocked is a subset of
 *    cooldownBlocked. routeBlocked and eligibleItems are exclusive of
 *    pending/cooling. Prompts state the recorded sums, never derived
 *    shares that imply a partition.
 *  - Recurring means recorded across days: a cell emits only when its
 *    in-window records reach SELECTION_BLOCKERS_MIN_UNITS across
 *    SELECTION_BLOCKERS_MIN_DAYS distinct UTC days — the same bars the
 *    sibling agent-action feed applies to this journal. Outcome cells
 *    ('claim-starved', 'backlog-gated') emit on that bar alone — the
 *    outcome IS the adverse condition. Blocker cells additionally
 *    require the gate's summed blocked count to reach the summed
 *    eligibleItems count across the same rows — blocked work must
 *    outnumber released work, so a healthy dedupe trickle never
 *    queues a session.
 *  - The evidence is this install's selection ledger: rows describe
 *    Phantom's own daemon machinery, so items emit only when the
 *    backlog target's repository name is 'phantom', the same
 *    last-segment rule the sibling fleet-evidence sources apply.
 *    Recorded repo/item fields are quoted as bounded samples inside
 *    prompts, never as item attribution.
 *  - Dedup is downstream. The item id embeds a stable hash of the cell
 *    — lane and kind, never the counts or timestamps — so a refresh
 *    re-derives the same id and appendUserBacklogItems adds only what
 *    is new; a gate that recovers simply stops re-adding.
 *  - Every emitted prompt keeps the evidence framing: counts are
 *    quoted only as recorded, the blocker mix is named, journal
 *    strings are scrubbed, flattened and capped before they reach a
 *    prompt, and the brief carries the usual no-change escape.
 */
import { createHash } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';

import { ashlrHome, CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { readLedgerTail } from '../router/outcomes.js';
import { scrubSecrets } from '../util/scrub.js';

/** Items one call may emit; the cell space is bounded by lanes × kinds. */
export const SELECTION_BLOCKERS_MAX_ITEMS = 10;
const SELECTION_BLOCKERS_ITEM_HARD_MAX = 25;
/**
 * Evidence window: fourteen days — the same span the sibling
 * agent-action feed applies to this journal, whose per-tick selection
 * rows are high-volume like the rest of the stream.
 */
export const SELECTION_BLOCKERS_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;
/** Future-skew allowance on record timestamps, same convention the sibling folds tolerate. */
const SELECTION_BLOCKERS_FUTURE_SKEW_MS = 60_000;
/** In-window records a cell needs before its tally counts as recurring. */
export const SELECTION_BLOCKERS_MIN_UNITS = 3;
/** Distinct UTC days the records must span — recurring means recorded across days. */
export const SELECTION_BLOCKERS_MIN_DAYS = 2;
/**
 * Bounded tail per date partition — the same 4 MiB the sibling
 * agent-action feed reads; a larger partition folds its retained tail
 * as a stated lower bound.
 */
export const SELECTION_BLOCKERS_FILE_TAIL_BYTES = 4 * 1024 * 1024;
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** Journal-recorded strings are untrusted text; flatten, scrub and cap before use. */
const FIELD_MAX = 160;
/** The fleet's own repository label: selection evidence is this install's machinery, never another target's. */
const FLEET_REPO_NAME = 'phantom';
/** Date-partition file names the writer produces: one <UTC-day>.jsonl per day. */
const PARTITION_RE = /^\d{4}-\d{2}-\d{2}\.jsonl$/;
const DAY_MS = 24 * 60 * 60 * 1000;
/** The drain-lane tag shape the writer's sanitizeTags admits (agent-action-ledger.ts). */
const DRAIN_TAG_RE = /^drain:(diagnostic-reslices|ordinary)$/;

const AGENT_ACTION_SCHEMA_VERSIONS = new Set([1, 2]);
const AGENT_ACTION_OUTCOMES = new Set([
  'started', 'ok', 'skipped', 'blocked', 'failed', 'proposal-created',
  'no-proposal', 'verified', 'judged', 'merged', 'rejected', 'unknown',
]);

/** The counts keys this fold consumes, mirrored from recordQueueSelectionAgentAction's counts block. */
const COUNT_KEYS = [
  'backlogItems',
  'eligibleItems',
  'pendingBlocked',
  'cooldownBlocked',
  'attemptCapBlocked',
  'routeBlocked',
  'fastRepairCooldown',
  'rawSelectCount',
  'selectCount',
  'selected',
  'claimed',
] as const;
type CountKey = (typeof COUNT_KEYS)[number];
type SelectionCounts = Record<CountKey, number | null>;

/** The blocker gates a cell can name; fastRepairCooldown is context, never a cell. */
const BLOCKER_KINDS = ['pendingBlocked', 'cooldownBlocked', 'attemptCapBlocked', 'routeBlocked'] as const;
type BlockerKind = (typeof BLOCKER_KINDS)[number];

const BLOCKER_LABEL: Record<BlockerKind, string> = {
  pendingBlocked: 'pending-proposal',
  cooldownBlocked: 'cooldown',
  attemptCapBlocked: 'attempt-cap',
  routeBlocked: 'route',
};

export interface SelectionBlockersItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Agent-actions directory override (default: <ashlrHome()>/agent-actions — agentActionsDir()'s own resolution); tests only. */
  agentActionsDirPath?: string;
  /** Most items one call emits (default SELECTION_BLOCKERS_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Evidence window in ms (default SELECTION_BLOCKERS_WINDOW_MS). */
  windowMs?: number;
  /** Clock anchoring the window (default: now). */
  now?: Date;
}

/** One validated daemon:selection row; counts hold null for keys the row did not record. */
export interface SelectionRow {
  atMs: number;
  utcDay: string;
  /** Selection lane: the recorded drain tag ('drain:<mode>') or 'normal'. */
  lane: string;
  /** The row carried the writer's 'auto-drain' tag (automatic drain selection). */
  autoDrain: boolean;
  outcome: 'ok' | 'blocked' | 'skipped';
  reason: string;
  counts: SelectionCounts;
  /** Recorded work-item repo when present; prompt sample context only, never cell identity. */
  repo: string;
  /** Recorded first-item id when present; hashed into prompt context only, never emitted raw. */
  itemId: string;
}

/** The repository name both vocabularies record: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

const utcDayOf = (atMs: number): string => new Date(atMs).toISOString().slice(0, 10);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** Journal-recorded strings are untrusted text; flatten runs of whitespace before use. */
function flatText(value: string): string {
  return value.replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim();
}

/** A recorded count: finite and non-negative; anything else reads as unrecorded, never a guessed number. */
function countValue(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

/**
 * Pure: validate one parsed journal line as a live `daemon:selection`
 * record. Returns null for anything off-contract — wrong schema,
 * unparseable ts, non-daemon actor, wrong kind/action, out-of-
 * vocabulary outcome, a reason outside the selection vocabulary, a
 * non-array tags field, a counts object that is not a record, or
 * missing/invalid backlogItems/eligibleItems (the gating math needs
 * both). Dry-run rows parse as valid records carrying isDryRun so the
 * caller's filter — not the parser — owns the exclusion.
 */
export function parseSelectionEntry(value: unknown): (SelectionRow & { isDryRun: boolean }) | null {
  if (!isRecord(value)) return null;
  const schemaVersion = value['schemaVersion'];
  if (typeof schemaVersion !== 'number' || !AGENT_ACTION_SCHEMA_VERSIONS.has(schemaVersion)) return null;
  const ts = value['ts'];
  const atMs = typeof ts === 'string' ? Date.parse(ts) : NaN;
  if (!Number.isFinite(atMs)) return null;
  if (value['actor'] !== 'daemon') return null;
  if (value['kind'] !== 'selection') return null;
  if (value['action'] !== 'daemon:selection') return null;
  const outcome = value['outcome'];
  if (typeof outcome !== 'string' || !AGENT_ACTION_OUTCOMES.has(outcome)) return null;
  if (outcome !== 'ok' && outcome !== 'blocked' && outcome !== 'skipped') return null;
  const summary = value['summary'];
  if (typeof summary !== 'string') return null;

  // Reason is bounded context, never cell identity — canonicalReason
  // emits the closed codes but legacy partitions can carry freer text.
  let reason = '';
  const rawReason = value['reason'];
  if (rawReason !== undefined && rawReason !== null) {
    if (typeof rawReason !== 'string') return null;
    reason = scrubSecrets(flatText(rawReason)).slice(0, FIELD_MAX);
  }

  const tagsRaw = value['tags'];
  let tags: string[] = [];
  if (tagsRaw !== undefined && tagsRaw !== null) {
    if (!Array.isArray(tagsRaw) || tagsRaw.some((tag) => typeof tag !== 'string')) return null;
    tags = tagsRaw as string[];
  }
  const isDryRun = reason === 'dry-run' || tags.includes('dry-run');
  const autoDrain = tags.includes('auto-drain');
  const drainTag = tags.find((tag) => DRAIN_TAG_RE.test(tag));
  const lane = drainTag !== undefined ? drainTag : 'normal';

  const countsRaw = value['counts'];
  if (!isRecord(countsRaw)) return null;
  const counts = {} as SelectionCounts;
  for (const key of COUNT_KEYS) {
    counts[key] = countValue(countsRaw[key]);
  }
  // The gating math needs the two gate totals; a row without them is
  // not selection evidence.
  if (counts['backlogItems'] === null || counts['eligibleItems'] === null) return null;

  let repo = '';
  const rawRepo = value['repo'];
  if (rawRepo !== undefined && rawRepo !== null) {
    if (typeof rawRepo !== 'string') return null;
    repo = scrubSecrets(flatText(rawRepo)).slice(0, FIELD_MAX);
  }
  let itemId = '';
  const rawItemId = value['itemId'];
  if (rawItemId !== undefined && rawItemId !== null) {
    if (typeof rawItemId !== 'string') return null;
    itemId = scrubSecrets(flatText(rawItemId)).slice(0, FIELD_MAX);
  }

  return {
    atMs,
    utcDay: utcDayOf(atMs),
    lane,
    autoDrain,
    outcome: outcome as SelectionRow['outcome'],
    reason,
    counts,
    repo,
    itemId,
    isDryRun,
  };
}

/**
 * Pure: parse one partition's text into validated live selection rows
 * plus the count of lines that were not on-contract selection records —
 * malformed JSON, off-contract rows and non-selection actions are all
 * counted, never guessed. Dry-run rows parse (they are valid records);
 * the fold excludes them.
 */
export function parseSelectionPartition(text: string): { rows: Array<SelectionRow & { isDryRun: boolean }>; invalidRows: number } {
  const rows: Array<SelectionRow & { isDryRun: boolean }> = [];
  let invalidRows = 0;
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    let value: unknown;
    try {
      value = JSON.parse(trimmed);
    } catch {
      invalidRows += 1;
      continue;
    }
    const row = parseSelectionEntry(value);
    if (row === null) { invalidRows += 1; continue; }
    rows.push(row);
  }
  return { rows, invalidRows };
}

/** One evidence cell's recurring tally across the in-window rows. */
interface SelectionCell {
  kind: 'claim-starved' | 'backlog-gated' | BlockerKind;
  lane: string;
  /** In-window live selection records carrying this cell's evidence. */
  units: number;
  /** Distinct UTC days those records fall on. */
  days: Set<string>;
  /** Summed backlogItems across the cell's rows (recorded work visible). */
  backlogTotal: number;
  /** Summed eligibleItems across the cell's rows (recorded releasable work). */
  eligibleTotal: number;
  /** Per-key summed counts across the cell's rows; null key = never recorded. */
  pendingTotal: number;
  cooldownTotal: number;
  attemptCapTotal: number;
  routeTotal: number;
  fastRepairTotal: number;
  rawSelectTotal: number;
  selectTotal: number;
  claimedTotal: number;
  /** Rows whose counts carried attemptCapBlocked — coverage note for prompts. */
  attemptCapKnown: number;
  /** Rows carrying the 'auto-drain' tag. */
  autoDrainTicks: number;
  /** Distinct recorded work-item repos, capped at PROMPT_REPO_SAMPLES_MAX. */
  repos: string[];
  repoOverflow: boolean;
  firstAtMs: number;
  lastAtMs: number;
}

const PROMPT_REPO_SAMPLES_MAX = 4;

function countSum(counts: SelectionCounts, key: CountKey): number {
  return counts[key] ?? 0;
}

function cellFor(cells: Map<string, SelectionCell>, kind: SelectionCell['kind'], lane: string): SelectionCell {
  const key = `${kind}${lane}`;
  let cell = cells.get(key);
  if (cell === undefined) {
    cell = {
      kind, lane,
      units: 0, days: new Set(),
      backlogTotal: 0, eligibleTotal: 0,
      pendingTotal: 0, cooldownTotal: 0, attemptCapTotal: 0, routeTotal: 0,
      fastRepairTotal: 0, rawSelectTotal: 0, selectTotal: 0, claimedTotal: 0,
      attemptCapKnown: 0, autoDrainTicks: 0,
      repos: [], repoOverflow: false,
      firstAtMs: Infinity, lastAtMs: -Infinity,
    };
    cells.set(key, cell);
  }
  return cell;
}

function touch(cell: SelectionCell, row: SelectionRow): void {
  cell.units += 1;
  cell.days.add(row.utcDay);
  cell.backlogTotal += countSum(row.counts, 'backlogItems');
  cell.eligibleTotal += countSum(row.counts, 'eligibleItems');
  cell.pendingTotal += countSum(row.counts, 'pendingBlocked');
  cell.cooldownTotal += countSum(row.counts, 'cooldownBlocked');
  cell.attemptCapTotal += countSum(row.counts, 'attemptCapBlocked');
  cell.routeTotal += countSum(row.counts, 'routeBlocked');
  cell.fastRepairTotal += countSum(row.counts, 'fastRepairCooldown');
  cell.rawSelectTotal += countSum(row.counts, 'rawSelectCount');
  cell.selectTotal += countSum(row.counts, 'selectCount');
  cell.claimedTotal += countSum(row.counts, 'claimed');
  if (row.counts['attemptCapBlocked'] !== null) cell.attemptCapKnown += 1;
  if (row.autoDrain) cell.autoDrainTicks += 1;
  cell.firstAtMs = Math.min(cell.firstAtMs, row.atMs);
  cell.lastAtMs = Math.max(cell.lastAtMs, row.atMs);
  if (row.repo !== '' && !cell.repos.includes(row.repo)) {
    if (cell.repos.length >= PROMPT_REPO_SAMPLES_MAX) { cell.repoOverflow = true; }
    else { cell.repos.push(row.repo); }
  }
}

function blockerTotalOf(cell: SelectionCell, kind: BlockerKind): number {
  switch (kind) {
    case 'pendingBlocked': return cell.pendingTotal;
    case 'cooldownBlocked': return cell.cooldownTotal;
    case 'attemptCapBlocked': return cell.attemptCapTotal;
    case 'routeBlocked': return cell.routeTotal;
  }
}

/**
 * Pure: fold validated live selection rows into per-cell tallies.
 * Outcome cells key on the claim verdict; blocker cells key on the
 * gate kind and emit only when the gate's blocked total reaches the
 * released-work total across the same rows. Dry-run rows never reach
 * this fold — the caller filters them — and rows outside the window
 * are counted, never guessed in.
 */
export function foldSelectionBlockers(
  rows: readonly (SelectionRow & { isDryRun: boolean })[],
  opts: { nowMs: number; windowMs?: number },
): { cells: SelectionCell[]; records: number; dryRun: number; outsideWindow: number } {
  const windowMs = opts.windowMs ?? SELECTION_BLOCKERS_WINDOW_MS;
  const windowStart = opts.nowMs - windowMs;
  const cells = new Map<string, SelectionCell>();
  let inWindow = 0;
  let dryRun = 0;
  let outsideWindow = 0;
  for (const row of rows) {
    if (row.atMs < windowStart || row.atMs > opts.nowMs + SELECTION_BLOCKERS_FUTURE_SKEW_MS) {
      outsideWindow += 1;
      continue;
    }
    if (row.isDryRun) { dryRun += 1; continue; }
    inWindow += 1;
    if (row.outcome === 'blocked') {
      touch(cellFor(cells, 'claim-starved', row.lane), row);
    } else if (row.outcome === 'skipped' && countSum(row.counts, 'backlogItems') > 0) {
      touch(cellFor(cells, 'backlog-gated', row.lane), row);
    }
    for (const kind of BLOCKER_KINDS) {
      if (countSum(row.counts, kind) > 0) touch(cellFor(cells, kind, row.lane), row);
    }
  }
  const recurring = [...cells.values()]
    .filter((cell) => {
      if (cell.units < SELECTION_BLOCKERS_MIN_UNITS || cell.days.size < SELECTION_BLOCKERS_MIN_DAYS) return false;
      if (cell.kind === 'claim-starved' || cell.kind === 'backlog-gated') return true;
      // A blocker cell emits only when its gate held at least as much
      // work as the fleet released across the same rows.
      return blockerTotalOf(cell, cell.kind) >= cell.eligibleTotal;
    })
    .sort((a, b) => b.units - a.units || a.kind.localeCompare(b.kind) || a.lane.localeCompare(b.lane));
  return { cells: recurring, records: inWindow, dryRun, outsideWindow };
}

/** The evidence pointers every prompt shares; the journal, its writer and its existing readers are named so the session can reproduce the fold. */
const EVIDENCE = 'The evidence is <ashlr>/agent-actions/<UTC-date>.jsonl under the Phantom state directory ($ASHLR_HOME when absolute, else ~/.ashlr — agentActionsDir() in src/core/fleet/agent-action-ledger.ts) — one append-only partition per UTC day named for the row\'s own timestamp, never rotated or deleted. recordAgentAction appends one sanitized AgentActionEvent per fleet action; the daemon loop\'s recordQueueSelectionAgentAction (src/core/daemon/loop.ts) writes one kind:\'selection\' action \'daemon:selection\' row per tick that reaches the claim stage with a non-empty backlog, carrying the selection gates\' per-tick tallies in `counts` (backlogItems, eligibleItems, pendingBlocked, cooldownBlocked, attemptCapBlocked, routeBlocked, fastRepairCooldown, rawSelectCount, selectCount, selected, claimed) plus the claim verdict as outcome (\'ok\' claimed work, \'blocked\' eligible work but zero claims, \'skipped\' nothing eligible) and the drain lane as a \'drain:<mode>\' tag. Its only readers until this feed were the web workspace card and control recent-actions list, the verse outcome-task context and fleet-live projections, the autonomy attempt/trajectory record folds, and agent-actions-backlog\'s failed/unknown recurrence cells — bounded views and a different outcome vocabulary, never a fold of the gate tallies. Dry-run ticks record the same action tagged \'dry-run\' and are excluded here.';

const NO_CHANGE = 'If the window has rolled forward, the gated or claim-starved rows were a transient burst the later selections recovered from, the recorded blockers name designed backpressure or an owner-intended hold (pending-proposal dedupe doing its job while merges catch up, cooldowns spacing retries, attempt caps parking exhausted items, routes legitimately unavailable for the enrolled fleet), the cause is owner-side or pinned ops machinery (credentials, billing, host resources, the installed schedules, the Security-reviewed files under contrib/mac and ~/.ashlr-runs/bin), or this checkout is not the fleet repository the journal describes — report no-change and name the evidence.';

function spanText(firstAtMs: number, lastAtMs: number): string {
  if (!Number.isFinite(firstAtMs) || !Number.isFinite(lastAtMs)) return '';
  const first = new Date(firstAtMs).toISOString();
  const last = new Date(lastAtMs).toISOString();
  return first === last ? ` Recorded ${first}.` : ` Recorded ${first} through ${last}.`;
}

function coverageNote(truncatedFiles: number, invalidRows: number, unreadableFiles: number, outsideWindow: number, dryRun: number): string {
  const notes: string[] = [];
  if (truncatedFiles > 0) notes.push(`${truncatedFiles} partition tail(s) dropped older rows, so every count is a lower bound`);
  if (unreadableFiles > 0) notes.push(`${unreadableFiles} partition(s) unreadable`);
  if (invalidRows > 0) notes.push(`${invalidRows} malformed or off-contract lines dropped`);
  if (dryRun > 0) notes.push(`${dryRun} dry-run selection row(s) excluded as simulations`);
  if (outsideWindow > 0) notes.push(`${outsideWindow} rows outside the window not counted`);
  return notes.length === 0 ? '' : ` ${notes.join('; ')}.`;
}

function reposText(cell: SelectionCell): string {
  if (cell.repos.length === 0) return 'no work-item repos were recorded on these rows';
  const joined = cell.repos.map((r) => `'${r}'`).join(', ');
  return cell.repoOverflow ? `recorded work-item repos include ${joined}, and more` : `recorded work-item repos: ${joined}`;
}

function cellCounts(cell: SelectionCell): string {
  return `${cell.units} in-window records across ${cell.days.size} UTC days`;
}

function laneText(cell: SelectionCell): string {
  return cell.lane === 'normal' ? 'the normal selection lane' : `the '${cell.lane}' drain lane`;
}

function autoDrainText(cell: SelectionCell): string {
  return cell.autoDrainTicks > 0 ? ` ${cell.autoDrainTicks} of the records are automatic-drain selections.` : '';
}

function blockerMixText(cell: SelectionCell): string {
  const parts: string[] = [];
  if (cell.pendingTotal > 0) parts.push(`pending-proposal ${cell.pendingTotal}`);
  if (cell.cooldownTotal > 0) parts.push(`cooldown ${cell.cooldownTotal}`);
  if (cell.attemptCapTotal > 0) parts.push(`attempt-cap-parked ${cell.attemptCapTotal}`);
  if (cell.routeTotal > 0) parts.push(`route-unavailable ${cell.routeTotal}`);
  if (cell.fastRepairTotal > 0) parts.push(`fast-repair-cooldown ${cell.fastRepairTotal}`);
  return parts.length === 0 ? 'no blocker tallies were recorded' : parts.join(', ');
}

function attemptCapCoverageText(cell: SelectionCell): string {
  if (cell.attemptCapKnown >= cell.units) return '';
  return ` attemptCapBlocked was recorded on ${cell.attemptCapKnown} of ${cell.units} rows — rows predating its count-key admission leave the parked tally a lower bound, never a zero claim.`;
}

function claimStarvedPrompt(cell: SelectionCell, truncatedFiles: number, invalidRows: number, unreadableFiles: number, outsideWindow: number, dryRun: number): string {
  return [
    `Phantom's daemon selection keeps finding eligible work its atomic claim refuses — ${cellCounts(cell)} on ${laneText(cell)} inside the window, the self-improvement work this backlog exists for.`,
    '',
    `recordQueueSelectionAgentAction writes outcome 'blocked' when eligibleItems > 0 yet claimedItems is empty: the telemetry gates passed the items but coordinator.claimItemsByLane returned nothing — lease contention with another machine, claim cooldown policies, per-lane quotas or fence losses at claim time. One blocked tick is a race; recurrence across days means the claim stage systematically fails to convert eligible work into dispatches while the backlog stays visible.${spanText(cell.firstAtMs, cell.lastAtMs)} Across the cell's rows the journal recorded ${cell.eligibleTotal} eligible item-observations against ${cell.backlogTotal} visible, with selection targets rawSelectCount ${cell.rawSelectTotal} → selectCount ${cell.selectTotal}. Blocker context on the same rows: ${blockerMixText(cell)}.${attemptCapCoverageText(cell)}${autoDrainText(cell)} ${reposText(cell)}.${coverageNote(truncatedFiles, invalidRows, unreadableFiles, outsideWindow, dryRun)}`,
    '',
    EVIDENCE,
    '',
    `Find why eligible work keeps failing the claim: read claimItemsByLane and the claim cooldown policies it applies (src/core/daemon/loop.ts around the claimLanes construction and the coordinator claim), check whether another machine or lane holds the leases the items need, and compare the recorded eligibleItems against what dispatch actually ran (the dispatches traces and proposalProduction summaries on the same ticks, plus metrics/jobs.jsonl claim rows). If the refusals are designed backpressure — quota, caps or contention the market intends — report no-change and name the evidence. ${NO_CHANGE}`,
  ].join('\n');
}

function backlogGatedPrompt(cell: SelectionCell, truncatedFiles: number, invalidRows: number, unreadableFiles: number, outsideWindow: number, dryRun: number): string {
  return [
    `Phantom's daemon selection keeps finding a visible backlog it cannot release — ${cellCounts(cell)} on ${laneText(cell)} inside the window where every recorded backlogItems count met zero eligibleItems, the self-improvement work this backlog exists for.`,
    '',
    `recordQueueSelectionAgentAction writes outcome 'skipped' when eligibleItems is 0: every item the tick could see was held by a gate — pendingBlocked (already covered by a PENDING proposal, the dedupe gate), cooldownBlocked (inside a generated-repair cooldown, including the attempt-cap-parked subset that never retries on a timer), or routeBlocked (no feasible claim route for the enrolled fleet). Recurrence across days means the fleet's visible work is systematically gated: the bottleneck is upstream of dispatch — proposal resolution, retry spacing, parked items or routing coverage — not engine capacity. One gated tick is a quiet backlog; a gated window is a pipeline stall.${spanText(cell.firstAtMs, cell.lastAtMs)} Across the cell's rows the journal recorded ${cell.backlogTotal} visible item-observations and ${cell.eligibleTotal} eligible. The recorded blocker mix: ${blockerMixText(cell)} — pending/cooldown tallies overlap by construction (an item can be both), attemptCapBlocked is the permanently parked subset of cooldownBlocked, and routeBlocked is exclusive of the other two.${attemptCapCoverageText(cell)}${autoDrainText(cell)} ${reposText(cell)}.${coverageNote(truncatedFiles, invalidRows, unreadableFiles, outsideWindow, dryRun)}`,
    '',
    EVIDENCE,
    '',
    `Find which gate holds the work: break the recorded mix down — pendingBlocked dominance means PENDING proposals are minting faster than they resolve (check the proposal inventory and merge lane health); cooldownBlocked with a large attemptCapBlocked share means items keep failing into cooldown and a growing set is parked for good (check the attempt-cap policy and what the parked items are); routeBlocked dominance means queued work has no feasible route on the enrolled fleet (check the router catalog and lane coverage for the recorded repos). If the gating is designed dedupe or owner-intended holds — report no-change and name the evidence. ${NO_CHANGE}`,
  ].join('\n');
}

function blockerPrompt(cell: SelectionCell, truncatedFiles: number, invalidRows: number, unreadableFiles: number, outsideWindow: number, dryRun: number): string {
  const kind = cell.kind as BlockerKind;
  const label = BLOCKER_LABEL[kind];
  const blocked = blockerTotalOf(cell, kind);
  const gateNote: Record<BlockerKind, string> = {
    pendingBlocked: 'the pending-proposal dedupe gate — items already covered by a PENDING proposal are held back so the fleet does not mint duplicates',
    cooldownBlocked: 'the generated-repair cooldown — items inside a recorded cooldown wait out their retry spacing',
    attemptCapBlocked: 'the attempt cap — items whose recorded attempt count exceeded their cap are parked for good rather than retried on a timer',
    routeBlocked: 'the route gate — items with no feasible claim route on the enrolled fleet are held back entirely',
  };
  return [
    `Phantom's daemon selection keeps recording '${label}' as the dominant hold on visible work — ${cellCounts(cell)} on ${laneText(cell)} inside the window, the self-improvement work this backlog exists for.`,
    '',
    `${gateNote[kind]}. Across the cell's rows the journal recorded ${blocked} blocked item-observations against ${cell.eligibleTotal} eligible — the gate is holding at least as much work as the fleet is releasing, which is why this cell emitted. The same rows saw ${cell.backlogTotal} visible item-observations; the full recorded blocker mix is ${blockerMixText(cell)} (pending/cooldown overlap by construction; attemptCapBlocked is the permanently parked subset of cooldownBlocked).${spanText(cell.firstAtMs, cell.lastAtMs)}${attemptCapCoverageText(cell)}${autoDrainText(cell)} ${reposText(cell)}.${coverageNote(truncatedFiles, invalidRows, unreadableFiles, outsideWindow, dryRun)}`,
    '',
    EVIDENCE,
    '',
    kind === 'pendingBlocked'
      ? `Find whether the proposal inventory is the bottleneck: count PENDING proposals against the merge lane's resolution rate (proposalProduction summaries, the auto-merge pass tallies, and the proposal store under <ashlr>), and check whether the covered items are genuinely duplicates or proposals that stalled before merge. If dedupe is correctly holding duplicate work while merges catch up — report no-change and name the evidence. ${NO_CHANGE}`
      : kind === 'cooldownBlocked'
        ? `Find whether the cooldown spacing is designed or starving: read the cooldown policy inputs (workedEvents, repairRecoveryHealthy, claimCooldownPolicyForSelectionItem in src/core/daemon/loop.ts) and the attempt-cap subset — items parked for good need a different remedy than items waiting out a timer. If the spacing is designed retry hygiene — report no-change and name the evidence. ${NO_CHANGE}`
        : kind === 'attemptCapBlocked'
          ? `Find what is parked for good: enumerate the items the attempt cap has parked (the worked-events ledger and the cap policy in src/core/daemon/loop.ts — workItemAttemptCapExceeded), check whether their failures share a cause the fleet could fix (a broken lane, a bad prompt class, a missing capability), and whether the cap itself needs review for items that keep hitting it. If the parked set is exhausted work correctly retired — report no-change and name the evidence. ${NO_CHANGE}`
          : `Find which routes are missing: enumerate the routeBlocked items' recorded repos and required capabilities, compare against the enrolled fleet's lanes and the router catalog (docs/ROUTER-CATALOG.md, contrib/router), and check whether the gap is a missing lane, a capability the router cannot express, or items queued for repos the fleet does not serve. If the unroutable work is outside the fleet's remit — report no-change and name the evidence. ${NO_CHANGE}`,
  ].join('\n');
}

function cellPrompt(cell: SelectionCell, truncatedFiles: number, invalidRows: number, unreadableFiles: number, outsideWindow: number, dryRun: number): string {
  if (cell.kind === 'claim-starved') return claimStarvedPrompt(cell, truncatedFiles, invalidRows, unreadableFiles, outsideWindow, dryRun);
  if (cell.kind === 'backlog-gated') return backlogGatedPrompt(cell, truncatedFiles, invalidRows, unreadableFiles, outsideWindow, dryRun);
  return blockerPrompt(cell, truncatedFiles, invalidRows, unreadableFiles, outsideWindow, dryRun);
}

function cellTitle(cell: SelectionCell): string {
  const lane = cell.lane === 'normal' ? '' : ` (${cell.lane})`;
  if (cell.kind === 'claim-starved') return `Daemon selection keeps refusing eligible work at claim${lane}`;
  if (cell.kind === 'backlog-gated') return `Daemon selection keeps finding a fully gated backlog${lane}`;
  return `Daemon selection keeps recording '${BLOCKER_LABEL[cell.kind as BlockerKind]}' as the dominant hold${lane}`;
}

const sha = (value: string): string => createHash('sha256').update(value).digest('hex').slice(0, 16);

function selectionItem(cell: SelectionCell, repo: string, truncatedFiles: number, invalidRows: number, unreadableFiles: number, outsideWindow: number, dryRun: number): CloudBacklogItem {
  const key = JSON.stringify([cell.kind, cell.lane]);
  return {
    id: `selection-blockers-${sha(key)}`,
    title: cellTitle(cell).slice(0, MAX_TITLE_CHARS),
    prompt: cellPrompt(cell, truncatedFiles, invalidRows, unreadableFiles, outsideWindow, dryRun),
    area: 'selection-blockers',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for the queue-selection gates' recurring evidence.
 * Total: any read or fold failure yields no items rather than throwing
 * into discovery.
 */
export async function selectionBlockersBacklogItems(opts: SelectionBlockersItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const dir = opts.agentActionsDirPath ?? join(ashlrHome(), 'agent-actions');
    if (typeof dir !== 'string' || dir === '') return [];
    const nowMs = (opts.now ?? new Date()).getTime();
    const windowMs = opts.windowMs ?? SELECTION_BLOCKERS_WINDOW_MS;
    // Only partitions whose UTC-day name can hold in-window rows are
    // read: the window's first day minus one for the writer's
    // filename/row boundary skew, through tomorrow for the same.
    const earliestDay = utcDayOf(nowMs - windowMs - DAY_MS);
    const latestDay = utcDayOf(nowMs + DAY_MS);
    let names: string[];
    try {
      names = await readdir(dir);
    } catch {
      return [];
    }
    const files = names
      .filter((name) => PARTITION_RE.test(name))
      .map((name) => name.slice(0, 10))
      .filter((day) => day >= earliestDay && day <= latestDay)
      .sort()
      .reverse()
      .map((day) => join(dir, `${day}.jsonl`));
    if (files.length === 0) return [];

    const reads = await Promise.all(files.map((path) => readLedgerTail(path, SELECTION_BLOCKERS_FILE_TAIL_BYTES)));
    const rows: Array<SelectionRow & { isDryRun: boolean }> = [];
    let invalidRows = 0;
    let truncatedFiles = 0;
    let unreadableFiles = 0;
    let readFiles = 0;
    for (const read of reads) {
      if (read.state !== 'read') {
        // A partition that vanished between readdir and open is a
        // non-event; anything else unreadable is stated, never guessed.
        if (read.state !== 'missing') unreadableFiles += 1;
        continue;
      }
      readFiles += 1;
      if (read.truncated) truncatedFiles += 1;
      const parsed = parseSelectionPartition(read.text);
      rows.push(...parsed.rows);
      invalidRows += parsed.invalidRows;
    }
    if (readFiles === 0) return [];

    const folded = foldSelectionBlockers(rows, { nowMs, windowMs });
    const items: CloudBacklogItem[] = [];
    for (const cell of folded.cells) {
      items.push(selectionItem(cell, repo, truncatedFiles, invalidRows, unreadableFiles, folded.outsideWindow, folded.dryRun));
    }
    const limit = Math.max(1, Math.min(opts.limit ?? SELECTION_BLOCKERS_MAX_ITEMS, SELECTION_BLOCKERS_ITEM_HARD_MAX));
    return items.slice(0, limit);
  } catch {
    return [];
  }
}
