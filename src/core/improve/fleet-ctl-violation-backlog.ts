/**
 * Fleet-controller tighten-only violations → self-improvement backlog items.
 *
 * Once per dispatchd tick, after W.apply_plan(PLAN) writes the shed
 * plan's effective targets, contrib/mac/dispatchd.py runs
 * fc.verify_tighten_only(FC_LANE_VIEW0, slots, LANES) — the backstop
 * that proves the fleet controller only ever tightened this tick —
 * and emits one line per violation through ev() to the runs-ROOT
 * <runs>/dispatch-events.log:
 *
 *   YYYY-MM-DD HH:MM:SS FLEET_CTL_VIOLATION <lane> hard_cap <new> > <old>
 *   YYYY-MM-DD HH:MM:SS FLEET_CTL_VIOLATION <lane> <field> <val> > hard_cap <cap>
 *   YYYY-MM-DD HH:MM:SS FLEET_CTL_VIOLATION <lane> effective_target <val> > target <tgt>
 *
 * The three shapes are verify_tighten_only's three checks: a lane's
 * hard_cap rose above (or became unreadable against) its tick-start
 * caps_snapshot value; a bound field (target, effective_target or
 * ceiling) sits above hard_cap; or effective_target exceeds the stored
 * target. The tick then reverts inline — hard_cap is restored from the
 * snapshot, clamp_lane re-clamps ceiling/floor/target, and
 * effective_target is min'd to target — so launches that tick used the
 * tightened values and the violation itself leaves NO other trace:
 * the restore writes slots dict keys directly, outside SlotWriter's
 * _note mutations, so the fleet-controller.jsonl ledger's mutations
 * list never records it, and controller-backlog folds only the ledger.
 *
 * Under the pinned writer every in-window mutation is already bounded —
 * SlotWriter.set_target clamps to min(hard_cap, pin), apply_plan's
 * effective_target is min(plan target, stored target, bound), and
 * clamp_lane ran at tick start — so a violation should be impossible.
 * When it fires, something outside that discipline wrote the slots
 * table: contrib/mac/dispatchd.py or fleet_controller.py drifted from
 * the reviewed source, a new slots.json writer appeared outside the
 * SlotWriter lock (a budget-overrides or fleet-profile reload path, a
 * supervisor hold write, a phm verb), or plan() produced an
 * out-of-bound value the writer then persisted. Until now the only
 * FLEET_CTL_VIOLATION reader was nobody — the line existed solely as
 * journal text while the control loop's own integrity alarm recurred
 * invisibly.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. The runs-root dispatch-events.log is read once through
 *    readLedgerTail's bounded no-follow tail; nothing is written and
 *    no network is touched. A missing, unreadable or oversized-tail-
 *    miss yields no items. The candidate-order trap applies: the
 *    planner-side queue/dispatch-events.log is a DIFFERENT stream —
 *    this feed reads the runs-root file dispatchd.py's ev() appends
 *    to, never the queue candidate.
 *  - Rows count only under the writer's contract: a parseable
 *    'YYYY-MM-DD HH:MM:SS' stamp inside the window (the log's local
 *    wall time read as UTC, the same convention the sibling
 *    dispatch-events.log folds apply), the FLEET_CTL_VIOLATION verb,
 *    and a body matching one of the three pinned violation shapes with
 *    a lane token inside the producer's identifier shape. A
 *    timestamped FLEET_CTL_VIOLATION row whose body matches no shape —
 *    or whose lane token fails the shape — is writer-drift evidence:
 *    well-formed-shape misses land in the 'unrecognized' cell so a new
 *    violation kind stays visible instead of bypassing the fold, and
 *    bodies that fail the lane contract count malformed. Timestamped
 *    rows that fail the event shape count as malformed, never
 *    guessed; non-FLEET_CTL event kinds are simply not evidence.
 *  - Recurring means recorded across days: a cell emits only at
 *    FLEET_CTL_VIOLATION_MIN_ROWS rows across
 *    FLEET_CTL_VIOLATION_MIN_DAYS distinct UTC days inside the window.
 *    Violations carry no job id — the unit is the recorded row, and a
 *    persistent drift fires every tick, so the day spread is what
 *    separates a recurring leak from a one-off tick anomaly.
 *  - Cells key on the violation kind and lane — (kind, lane) for the
 *    two single-field kinds, (kind, field, lane) for over-cap since
 *    target-, effective_target- and ceiling-over-cap are different
 *    drift — never on the recorded values, which vary per tick. The
 *    unrecognized cell is one drift bucket recording bounded lane and
 *    suffix tallies.
 *  - Truncation is stated, never hidden: when the bounded tail cuts
 *    older rows, every prompt says the counts are a lower bound.
 *  - Fleet machinery only: the journal describes this install's
 *    dispatch machinery and carries no repository column, so items
 *    emit only when the backlog target's repository name is
 *    'phantom' — the same last-segment rule the sibling
 *    fleet-evidence sources apply. Dedup is downstream: the item id
 *    hashes the cell identity (kind, field and lane — never counts,
 *    values or timestamps), so a refresh re-derives the same id while
 *    the violation persists and a quiet window simply stops re-adding.
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { readLedgerTail } from '../router/outcomes.js';

/** Items one call may emit; cells are bounded by kind x field x lane x closed-vocabulary diversity. */
export const FLEET_CTL_VIOLATION_MAX_ITEMS = 8;
const FLEET_CTL_VIOLATION_ITEM_HARD_MAX = 25;
/** Evidence window: the sibling fleet-evidence convention. */
export const FLEET_CTL_VIOLATION_WINDOW_HOURS = 168;
/**
 * Bounded tail of the append-only journal — the same 8 MiB the sibling
 * fleet folds (backoff-containment, ready-lock, reap-timeout, remap,
 * flash-refused) read this log at. At the observed dispatch cadence
 * that covers several days of ticks; prompts state any truncation as
 * a lower bound.
 */
export const FLEET_CTL_VIOLATION_TAIL_BYTES = 8 * 1024 * 1024;
/** Recorded violation rows a cell needs inside the window… */
export const FLEET_CTL_VIOLATION_MIN_ROWS = 3;
/** …spread across at least this many distinct UTC days. */
export const FLEET_CTL_VIOLATION_MIN_DAYS = 2;
/** Journal path under the runs dir: the runs-ROOT file dispatchd.py's ev() appends to (never queue/dispatch-events.log, a different stream). */
export const FLEET_CTL_VIOLATION_EVENTS_RELATIVE = 'dispatch-events.log';
/** The fleet's own repository label: violation evidence is this install's machinery, never another target's. */
const FLEET_REPO_NAME = 'phantom';
/** Lane-id shape the sibling folds apply to this journal's lane tokens. */
const LANE = /^[A-Za-z0-9][A-Za-z0-9._@-]{0,63}$/;
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** Distinct recorded bodies quoted per cell inside one prompt. */
const MAX_CELL_SAMPLES = 3;
/** Per-sample character cap inside a prompt (bodies are already single-line). */
const MAX_SAMPLE_CHARS = 160;
/** Distinct lane tokens quoted on the unrecognized cell before the remainder is summarized. */
const MAX_CELL_LANES = 6;

export interface FleetCtlViolationItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Runs dir holding dispatch-events.log; $ASHLR_RUNS_DIR wins when absolute, else ~/.ashlr-runs. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Evidence window in hours (default FLEET_CTL_VIOLATION_WINDOW_HOURS). */
  windowHours?: number;
  /** Journal override (default: <runsDir>/dispatch-events.log). */
  journalPath?: string;
  /** Most items one call emits (default FLEET_CTL_VIOLATION_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Clock anchoring the window (default: now). */
  now?: Date;
}

/** The violation kinds verify_tighten_only's three checks emit, plus the drift bucket. */
export type FleetCtlViolationKind = 'hard-cap' | 'over-cap' | 'effective-over-target' | 'unrecognized';

/** One recurring cell: a (kind, lane) or (kind, field, lane) violation group, or the unrecognized drift bucket. */
export interface FleetCtlViolationCell {
  /** 'hard-cap:<lane>', 'over-cap:<field>:<lane>', 'effective-over-target:<lane>' or 'unrecognized'. */
  cellKey: string;
  /** The check that fired; 'unrecognized' for bodies outside the pinned shapes. */
  kind: FleetCtlViolationKind;
  /** The recorded lane token on typed cells; null on the unrecognized cell. */
  lane: string | null;
  /** The bound field on over-cap cells (target | effective_target | ceiling); null elsewhere. */
  field: string | null;
  /** Total valid rows folded into the cell. */
  rows: number;
  /** Distinct UTC days the cell's rows span inside the window. */
  days: number;
  /** Up to MAX_CELL_SAMPLES recorded violation bodies (lane included, values verbatim). */
  samples: string[];
  /** Distinct lane tokens observed on the unrecognized cell (capped); empty on typed cells. */
  lanes: string[];
  /** ISO bounds of the cell's recorded rows; null when none carried a usable timestamp. */
  firstSeen: string | null;
  lastSeen: string | null;
}

export interface FleetCtlViolationFold {
  cells: FleetCtlViolationCell[];
  /** Timestamped FLEET_CTL_VIOLATION rows whose body failed the lane contract, plus other corrupt timestamped rows. */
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
 * backoff-containment-backlog.ts and the other dispatch-events.log
 * folds apply to this journal.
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
const VERB = 'FLEET_CTL_VIOLATION ';

/**
 * The three violation shapes verify_tighten_only emits, mirrored from
 * fleet_controller.py. Values are Python %r renderings — ints, None or
 * quoted strings — matched loosely as non-space tokens and kept
 * verbatim as evidence; the structural tokens (lane position, field
 * names, 'hard_cap', '>', 'target') are the contract.
 */
const HARD_CAP = /^(\S+) hard_cap (\S+) > (\S+)$/;
const OVER_CAP = /^(\S+) (target|effective_target|ceiling) (\S+) > hard_cap (\S+)$/;
const EFFECTIVE_OVER = /^(\S+) effective_target (\S+) > target (\S+)$/;

interface ParsedRow {
  ms: number;
  kind: Exclude<FleetCtlViolationKind, 'unrecognized'>;
  lane: string;
  field: string | null;
  body: string;
}

/**
 * Parse one journal line's post-timestamp remainder into a
 * tighten-only violation row. Returns null when the line is not a
 * FLEET_CTL_VIOLATION event at all, 'malformed' when it carries the
 * verb but its lane token fails the writer's identifier shape, a
 * ParsedRow for one of the three pinned shapes, and 'unrecognized'
 * for a well-formed-prefix body outside the closed vocabulary.
 */
function parseRow(rest: string, ms: number): ParsedRow | 'malformed' | 'unrecognized' | null {
  if (!rest.startsWith(VERB)) return null;
  const body = rest.slice(VERB.length);
  const hardCap = HARD_CAP.exec(body);
  if (hardCap !== null) {
    if (!LANE.test(hardCap[1]!)) return 'malformed';
    return { ms, kind: 'hard-cap', lane: hardCap[1]!, field: null, body };
  }
  const overCap = OVER_CAP.exec(body);
  if (overCap !== null) {
    if (!LANE.test(overCap[1]!)) return 'malformed';
    return { ms, kind: 'over-cap', lane: overCap[1]!, field: overCap[2]!, body };
  }
  const effectiveOver = EFFECTIVE_OVER.exec(body);
  if (effectiveOver !== null) {
    if (!LANE.test(effectiveOver[1]!)) return 'malformed';
    return { ms, kind: 'effective-over-target', lane: effectiveOver[1]!, field: null, body };
  }
  return 'unrecognized';
}

interface Acc {
  rows: number;
  days: Set<string>;
  samples: string[];
  lanes: Set<string>;
  firstMs: number | null;
  lastMs: number | null;
}

const newAcc = (): Acc => ({
  rows: 0, days: new Set(), samples: [], lanes: new Set(), firstMs: null, lastMs: null,
});

/** Record one row: bump tallies, keep bounded distinct samples, track the UTC day and time bounds. */
const touch = (acc: Acc, ms: number, sample: string, lane: string | null): void => {
  acc.rows += 1;
  acc.days.add(dayOfMs(ms));
  if (acc.samples.length < MAX_CELL_SAMPLES && !acc.samples.includes(sample)) {
    acc.samples.push(sample === '' ? '(none)' : sample.slice(0, MAX_SAMPLE_CHARS));
  }
  if (lane !== null && LANE.test(lane) && acc.lanes.size < MAX_CELL_LANES && !acc.lanes.has(lane)) {
    acc.lanes.add(lane);
  }
  acc.firstMs = acc.firstMs === null ? ms : Math.min(acc.firstMs, ms);
  acc.lastMs = acc.lastMs === null ? ms : Math.max(acc.lastMs, ms);
};

/**
 * Pure: fold one journal tail into per-cell tighten-only violation
 * groups. Only FLEET_CTL_VIOLATION rows inside [nowMs - windowHours,
 * nowMs] count; other event kinds, out-of-window rows and malformed
 * bodies are skipped.
 */
export function foldFleetCtlViolationEvents(text: string, nowMs: number, windowHours: number): FleetCtlViolationFold {
  const since = nowMs - windowHours * 3_600_000;
  const until = nowMs;
  const fold: FleetCtlViolationFold = { cells: [], malformedLines: 0 };
  const typed = new Map<string, { kind: Exclude<FleetCtlViolationKind, 'unrecognized'>; lane: string; field: string | null; acc: Acc }>();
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
    if (ms < since || ms > until) continue;
    const parsed = parseRow(rest, ms);
    if (parsed === 'malformed') { fold.malformedLines += 1; continue; }
    if (parsed === 'unrecognized') {
      // Verdict drift: a body outside the three pinned shapes. The lane
      // position is not guaranteed, so lanes stay tallies, not the key.
      const body = rest.slice(VERB.length);
      const lead = body.split(/\s+/, 1)[0] ?? '';
      touch(drift, ms, body, lead === '' ? null : lead);
      continue;
    }
    if (parsed === null) continue;

    const cellKey = parsed.kind === 'over-cap'
      ? `over-cap:${parsed.field}:${parsed.lane}`
      : `${parsed.kind}:${parsed.lane}`;
    let cell = typed.get(cellKey);
    if (cell === undefined) {
      cell = { kind: parsed.kind, lane: parsed.lane, field: parsed.field, acc: newAcc() };
      typed.set(cellKey, cell);
    }
    touch(cell.acc, parsed.ms, parsed.body, null);
  }

  const toCell = (cellKey: string, kind: FleetCtlViolationKind, lane: string | null, field: string | null, acc: Acc): FleetCtlViolationCell => ({
    cellKey,
    kind,
    lane,
    field,
    rows: acc.rows,
    days: acc.days.size,
    samples: acc.samples,
    lanes: [...acc.lanes].sort(),
    firstSeen: acc.firstMs === null ? null : new Date(acc.firstMs).toISOString(),
    lastSeen: acc.lastMs === null ? null : new Date(acc.lastMs).toISOString(),
  });

  fold.cells = [
    ...[...typed.entries()].map(([key, cell]) => toCell(key, cell.kind, cell.lane, cell.field, cell.acc)),
    ...(drift.rows > 0 ? [toCell('unrecognized', 'unrecognized', null, null, drift)] : []),
  ].sort((a, b) => b.rows - a.rows || b.days - a.days || a.cellKey.localeCompare(b.cellKey));
  return fold;
}

// ---------------------------------------------------------------------------
// Cells — recurring evidence only
// ---------------------------------------------------------------------------

/**
 * Pure: cells whose recorded violation evidence reaches the recurring
 * bars — enough rows across enough distinct UTC days. Sorted by row
 * count descending — the most persistent violations first — then day
 * count, then cell key.
 */
export function fleetCtlViolationCells(fold: FleetCtlViolationFold): FleetCtlViolationCell[] {
  return fold.cells
    .filter((cell) => cell.rows >= FLEET_CTL_VIOLATION_MIN_ROWS && cell.days >= FLEET_CTL_VIOLATION_MIN_DAYS)
    .sort((a, b) => b.rows - a.rows || b.days - a.days || a.cellKey.localeCompare(b.cellKey));
}

// ---------------------------------------------------------------------------
// Item builders
// ---------------------------------------------------------------------------

const EVIDENCE = 'The evidence is dispatch-events.log at the root of the fleet runs directory (~/.ashlr-runs or $ASHLR_RUNS_DIR) — the runs-ROOT append-only journal contrib/mac/dispatchd.py\'s ev() writes each tick, a different stream from queue/dispatch-events.log (planner events) and from metrics/jobs.jsonl (the metric() receipts), and from metrics/fleet-controller.jsonl (the per-tick ledger controller-backlog folds — the tighten-only restore writes slots keys directly outside SlotWriter\'s _note mutations, so violations never reach that ledger). Once per tick, after W.apply_plan(PLAN) persists the shed plan\'s effective targets, dispatchd runs fc.verify_tighten_only(FC_LANE_VIEW0, slots, LANES) — the backstop proving the controller only tightened — and emits one FLEET_CTL_VIOLATION line per breach before reverting inline (hard_cap restored from the tick-start caps_snapshot, clamp_lane re-clamps ceiling/floor/target, effective_target min\'d to target). The checker is contrib/mac/fleet_controller.py; the writer and restore are pinned, Security-reviewed ops machinery in contrib/mac that agents never edit live.';

const NO_CHANGE = 'If the window has rolled forward, the violations traced to a deliberate one-off (an operator hand-editing slots.json while a tick ran, a pinned-file swap mid-deploy), the bound drift was already fixed or re-conformed, this checkout is not the fleet repository the journal describes, or the cause is pinned/host-side machinery — report no-change and name the evidence.';

const boundNote = (lowerBound: boolean): string =>
  lowerBound ? ' The journal tail was truncated at the bounded read, so these counts cover only the retained window — a lower bound, not the full window.' : '';

function seenText(cell: FleetCtlViolationCell): string {
  if (cell.firstSeen === null || cell.lastSeen === null) return '';
  return cell.firstSeen === cell.lastSeen
    ? ` Recorded ${cell.firstSeen}.`
    : ` Recorded ${cell.firstSeen} through ${cell.lastSeen}.`;
}

function samplesText(cell: FleetCtlViolationCell): string {
  return cell.samples.length === 0 ? '' : ` Recorded violation(s): ${cell.samples.map((s) => `'${s}'`).join(', ')}.`;
}

const KIND_TEXT: Record<Exclude<FleetCtlViolationKind, 'unrecognized'>, { check: string; meaning: string; hunt: string }> = {
  'hard-cap': {
    check: 'a lane\'s hard_cap rose above — or became unreadable against — its tick-start caps_snapshot value',
    meaning: 'the absolute per-lane bound every other clamp resolves against moved upward mid-tick, or the stored value stopped being a non-negative int; either way the cap the rest of the tick trusted is not the cap that was pinned at tick start',
    hunt: 'which writer touched the lane\'s hard_cap between the tick-start snapshot and the verify — inside the pinned tick nothing writes hard_cap after clamp_lane, so look for drift: a new slots.json writer outside the SlotWriter lock (a supervisor hold write, a budget-overrides or fleet-profile reload path, a phm verb), a contrib/mac/dispatchd.py or fleet_controller.py change that adds a cap write, or slots.json content arriving pre-corrupted. A hard_cap that reads None or a quoted string in the recorded samples means the stored value itself went unreadable — check who wrote slots.json and whether the operator cap was hand-lowered while the lane\'s ceiling stayed high',
  },
  'over-cap': {
    check: 'a bound field (target, effective_target or ceiling) sits above hard_cap',
    meaning: 'a lane\'s own bookkeeping now claims more concurrency than its absolute cap allows — the exact state clamp_lane exists to prevent, re-appearing after the tick-start clamp ran',
    hunt: 'which field keeps exceeding the cap and which writer set it — SlotWriter.set_target clamps to min(hard_cap, pin) and apply_plan\'s effective_target is min(plan, stored target, bound), so a recurring over-cap means either the stored slots.json arrived with the field already above cap and nothing re-clamped it mid-tick, a drifted writer bypassed the clamp, or hard_cap itself dropped below a previously-valid field. Check the recorded field tallies against slots.json on disk and the fleet-profile/budget-overrides inputs that feed DEFAULT',
  },
  'effective-over-target': {
    check: 'effective_target exceeds the stored target',
    meaning: 'the shed plan granted a lane more effective concurrency than its own stored desired target — launches that tick could have used capacity the lane never asked for',
    hunt: 'apply_plan computes effective_target as min(plan target, stored target, bound), so this violation means the stored target moved DOWN between FC_VIEW construction and apply_plan — the SLOTS adjustments (ratelimit halving, disk-gate halve, devin step-down, the floor restore) all run through W.set_target and are visible in the ledger\'s mutations — or a drifted plan/write path set effective_target directly. Cross-check the lane\'s mutation rows in metrics/fleet-controller.jsonl around the violation timestamps for a same-tick target decrease, and diff the pinned apply_plan against the live copy',
  },
};

function violationPrompt(cell: FleetCtlViolationCell, lowerBound: boolean): string {
  const kind = KIND_TEXT[cell.kind as Exclude<FleetCtlViolationKind, 'unrecognized'>];
  const fieldText = cell.field === null ? '' : ` (field '${cell.field}')`;
  return [
    `Phantom's fleet controller keeps breaking its own tighten-only bound on lane '${cell.lane}'${fieldText} — ${cell.rows} recorded FLEET_CTL_VIOLATION row(s) across ${cell.days} UTC day(s) inside the window, the self-improvement work this backlog exists for.`,
    '',
    `Each 'FLEET_CTL_VIOLATION <lane> …' row is dispatchd's own verdict that ${kind.check}: after W.apply_plan(PLAN) persisted the tick's plan, verify_tighten_only found that ${kind.meaning}. The backstop then reverted inline before launch accounting, so the fleet kept tightening — but a violation that should be impossible under the pinned writer fired anyway, and it leaves no trace outside this journal line.${seenText(cell)}${samplesText(cell)}${boundNote(lowerBound)}`,
    '',
    EVIDENCE,
    '',
    `Find which side owns the recurring violations before changing anything: ${kind.hunt}. Fix what lives here — for example a slots.json producer in src/ or the queue machinery that writes lane bounds outside the SlotWriter discipline, a reader that should surface tighten-only breaches the way this backlog item does, or queue evidence that attributes the violating write. If the pinned rule list is what drifted — contrib/mac/fleet_controller.py and contrib/mac/dispatchd.py are the reviewed sources and the live copies install only through the Security-reviewed path — name the drift; a tighten-only check that fires on legitimate fleet operation is a finding with the offending slots.json state attached, never a check to weaken, bypass or re-pin from a session.`,
    '',
    `If the window has rolled forward, the violations traced to a deliberate one-off or a since-reconverged pinned-file swap, this checkout is not the fleet repository the journal describes, or the cause is pinned/host-side machinery — report no-change and name the evidence. ${NO_CHANGE}`,
  ].join('\n');
}

function unrecognizedPrompt(cell: FleetCtlViolationCell, lowerBound: boolean): string {
  const lanesText = cell.lanes.length === 0
    ? ' No lane attribution is recorded beyond the rows themselves.'
    : ` Recorded lanes: ${cell.lanes.slice(0, MAX_CELL_LANES).join(', ')}${cell.lanes.length > MAX_CELL_LANES ? ' (and more)' : ''}.`;
  return [
    `Phantom's fleet controller keeps emitting FLEET_CTL_VIOLATION rows outside the writer's closed vocabulary — ${cell.rows} row(s) across ${cell.days} UTC day(s) inside the window.${lanesText}`,
    '',
    `Each row carries the verb but a body no fold recognizes. The pinned writer's violation slot is closed at three shapes — '<lane> hard_cap <new> > <old>' (the cap check), '<lane> target|effective_target|ceiling <val> > hard_cap <cap>' (a bound field over cap) and '<lane> effective_target <val> > target <tgt>' (effective over stored) — so an unknown body means either contrib/mac/fleet_controller.py's verify_tighten_only drifted to a fourth check, contrib/mac/dispatchd.py emits the verb from a new call site, or the journal line is corruption — and whatever it means, it is control-loop evidence this repository cannot yet classify.${seenText(cell)}${samplesText(cell)}${boundNote(lowerBound)}`,
    '',
    EVIDENCE,
    '',
    `Find which side owns the drift before changing anything: diff the live ~/.ashlr-runs/bin/fleet_controller.py and dispatchd.py against contrib/mac/ (the pinned files install only through the reviewed path — a live diff means the pin broke, a Security matter to report), and check whether the recorded bodies name a new tighten-only check this repository should fold — verify_tighten_only's callers are the only writers of this vocabulary. If the bodies are a deliberate ops-side change, the fold needs a reviewed update naming the new shape; if they are corruption or forgery, the journal's integrity is the finding.`,
    '',
    `If the window has rolled forward, the drift was a transient pinned-file state that has since re-converged, this checkout is not the fleet repository the journal describes, or the cause is pinned/host-side machinery — report no-change and name the evidence. ${NO_CHANGE}`,
  ].join('\n');
}

const KIND_TITLE: Record<Exclude<FleetCtlViolationKind, 'unrecognized'>, (lane: string, field: string | null) => string> = {
  'hard-cap': (lane) => `Lane '${lane}' hard cap broke the tighten-only bound`,
  'over-cap': (lane, field) => `Lane '${lane}' ${field ?? 'bound field'} sits above its hard cap`,
  'effective-over-target': (lane) => `Lane '${lane}' effective target exceeds its stored target`,
};

function fleetCtlViolationItem(cell: FleetCtlViolationCell, repo: string, truncated: boolean): CloudBacklogItem {
  const isTyped = cell.kind !== 'unrecognized';
  const title = (isTyped
    ? KIND_TITLE[cell.kind as Exclude<FleetCtlViolationKind, 'unrecognized'>](cell.lane ?? '', cell.field)
    : 'Fleet-controller violation rows outside the writer\'s vocabulary'
  ).slice(0, MAX_TITLE_CHARS);
  return {
    id: `fleet-ctl-violation-${sha(`ctl-violation:${cell.cellKey}`)}`,
    title,
    prompt: isTyped ? violationPrompt(cell, truncated) : unrecognizedPrompt(cell, truncated),
    area: 'ctl-violation',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for the dispatch-events journal's recurring
 * tighten-only violation cells. Total: any read or fold failure yields
 * no items rather than throwing into discovery.
 */
export async function fleetCtlViolationBacklogItems(opts: FleetCtlViolationItemsOptions): Promise<CloudBacklogItem[]> {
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
    const windowHours = opts.windowHours ?? FLEET_CTL_VIOLATION_WINDOW_HOURS;
    const path = opts.journalPath ?? join(runsDir, FLEET_CTL_VIOLATION_EVENTS_RELATIVE);
    const tail = await readLedgerTail(path, FLEET_CTL_VIOLATION_TAIL_BYTES);
    if (tail.state !== 'read') return [];
    const fold = foldFleetCtlViolationEvents(tail.text, nowMs, windowHours);
    const cells = fleetCtlViolationCells(fold);
    if (cells.length === 0) return [];
    const limit = Math.max(1, Math.min(opts.limit ?? FLEET_CTL_VIOLATION_MAX_ITEMS, FLEET_CTL_VIOLATION_ITEM_HARD_MAX));
    return cells.slice(0, limit).map((cell) => fleetCtlViolationItem(cell, repo, tail.truncated));
  } catch {
    return [];
  }
}
