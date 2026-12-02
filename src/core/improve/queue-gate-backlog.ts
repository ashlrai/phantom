/**
 * queue-gate-backlog.ts — fold the dispatcher's QUEUE_GATE verdicts into
 * the improvement backlog.
 *
 * Source: the runs-ROOT append-only journal
 * `<runsDir>/dispatch-events.log` — the file contrib/mac/dispatchd.py's
 * ev() appends `<local 'YYYY-MM-DD HH:MM:SS'> <EVENT> …` lines to each
 * tick (a different stream from queue/dispatch-events.log, the planner
 * journal, and from queue/lane-target-changes.log, the TypeScript
 * lane-capacity audit log). Every adapt tick dispatchd.py reads
 * queue_gate.read_gate(Q) — admission.json's cap, ready.tsv's rows and
 * router-queue.md's RETIRED ids — falls back to a direct
 * queue_gate.allowance() call when read_gate reports depth=None, and
 * records one line:
 *
 *   QUEUE_GATE allow=<int> depth=<int|None> target=<int|None> src=dispatchd
 *
 * where allowance() computes depth as the count of distinct
 * non-retired, well-formed ready.tsv ids (PARKED- rows excluded),
 * target as max(8, (5*cap+1)//2) and allow as max(0, target - depth).
 * Until now the family had no reader: the empty-gate fold counts
 * SKIPPED_EMPTY job outcomes, the unfed-lane reports measure slot
 * starvation after the fact, restock.py prints its own QUEUE_GATE
 * verdicts to stderr (never this journal), and queue_gate.py --json
 * answers only the live reading with no history — so a ready queue
 * that kept running below the gate's own buffer, or gate ticks that
 * kept reporting the queue blind, never became work.
 *
 * Honesty rules this feed keeps:
 *  - Read-only, bounded: the journal is read through readLedgerTail at
 *    QUEUE_GATE_TAIL_BYTES (the same 8 MiB the sibling fleet folds
 *    read this log at); a truncated tail is stated in every prompt as
 *    a lower bound, never hidden.
 *  - Recurring evidence only: a cell emits at QUEUE_GATE_MIN_ROWS
 *    recorded ticks across QUEUE_GATE_MIN_DAYS distinct UTC days
 *    inside the QUEUE_GATE_WINDOW_HOURS window — the same bars the
 *    sibling per-tick folds apply, so a single bad patch or one
 *    overnight dip stays context, not a cell.
 *  - depth=0 is ambiguous and stays ambiguous: allowance() counts 0
 *    both for a genuinely empty ready.tsv and for one rd() could not
 *    read (OSError → ""), and the prompt says so rather than claiming
 *    starvation.
 *  - The blind state is grammar, not assumption: dispatchd's ev() line
 *    always resolves read_gate's depth=None through the allowance()
 *    fallback before logging, so int-only rows are the pinned writer's
 *    shape; depth=None/target=None rows are still folded — as their
 *    own 'blind' cell — because the format string renders None and a
 *    different writer (restock.py's stderr contract prints exactly
 *    that shape) or a changed emit path landing them is itself
 *    evidence.
 *  - Well-formed rows that are none of starved/thin/blind — the
 *    ordinary open and at/over-target ticks — fold into window totals
 *    quoted as context and never form cells: a full queue is the
 *    gate's designed state, not adverse evidence.
 *  - Bodies outside the pinned grammar land in the single
 *    'fleet:unrecognized' drift cell with bounded scrubbed samples —
 *    pinned-writer drift stays visible, never silently classified.
 *  - The log's local wall-time stamps carry no zone; reading them as
 *    UTC keeps every row on one clock — the same convention
 *    route-journal-backlog.ts and the other dispatch-events.log folds
 *    apply to this journal.
 *  - Fleet machinery only: the journal describes this install's
 *    dispatch machinery and carries no repo column, so items emit only
 *    when the backlog target's repository name is 'phantom' — the same
 *    last-segment rule the sibling fleet-evidence sources apply. Dedup
 *    is downstream: the item id hashes the cell kind only (never
 *    counts, depths, targets or timestamps), so a refresh re-derives
 *    the same id while the pattern persists and a quiet window simply
 *    stops re-adding.
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { readLedgerTail } from '../router/outcomes.js';
import { scrubSecrets } from '../util/scrub.js';

/** Items one call may emit; cells are bounded by kind diversity (four). */
export const QUEUE_GATE_MAX_ITEMS = 10;
const QUEUE_GATE_ITEM_HARD_MAX = 25;
/** Evidence window: the sibling fleet-evidence convention. */
export const QUEUE_GATE_WINDOW_HOURS = 168;
/**
 * Bounded tail of the append-only journal — the same 8 MiB the sibling
 * fleet folds (route-journal, lane-capacity, disk-guard, ready-lock,
 * remap, devin-route, reap-timeout) read this log at. At the observed
 * dispatch cadence that covers several days of ticks; prompts state
 * any truncation as a lower bound.
 */
export const QUEUE_GATE_TAIL_BYTES = 8 * 1024 * 1024;
/** Recorded ticks a cell needs inside the window… */
export const QUEUE_GATE_MIN_ROWS = 3;
/** …all inside this many distinct UTC days. */
export const QUEUE_GATE_MIN_DAYS = 2;
/**
 * The starved bar: allowance() floors every target at max(8, …), so a
 * depth under 8 means the ready queue ran below the gate's own minimum
 * buffer regardless of the live cap.
 */
export const QUEUE_GATE_STARVED_DEPTH = 8;
/** Journal path under the runs dir: the runs-ROOT file dispatchd.py's ev() appends to (never queue/dispatch-events.log, a different stream). */
export const QUEUE_GATE_EVENTS_RELATIVE = 'dispatch-events.log';
/** The fleet's own repository label: gate evidence is this install's machinery, never another target's. */
const FLEET_REPO_NAME = 'phantom';
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** Distinct body samples quoted on the unrecognized cell before the remainder is summarized. */
const MAX_CELL_SAMPLES = 3;
/** Per-sample character cap inside a prompt. */
const MAX_SAMPLE_CHARS = 160;

const fieldText = (value: string, max: number): string =>
  scrubSecrets(value).replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, max);

export interface QueueGateItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Runs dir holding dispatch-events.log; $ASHLR_RUNS_DIR wins when absolute, else ~/.ashlr-runs. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Evidence window in hours (default QUEUE_GATE_WINDOW_HOURS). */
  windowHours?: number;
  /** Journal override (default: <runsDir>/dispatch-events.log). */
  journalPath?: string;
  /** Most items one call emits (default QUEUE_GATE_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Clock anchoring the window (default: now). */
  now?: Date;
}

/** The cell-forming gate states; 'open' rows fold as window totals and 'unrecognized' is the drift bucket. */
export type QueueGateKind = 'starved' | 'thin' | 'blind';
export type QueueGateDetail = QueueGateKind | 'unrecognized';

export interface QueueGateCell {
  /** The kind itself — 'starved' | 'thin' | 'blind' — or 'fleet:unrecognized' for bodies outside the pinned grammar. */
  cellKey: string;
  kind: QueueGateDetail;
  /** Total recorded rows folded into the cell. */
  rows: number;
  /** Distinct UTC days the cell's rows span inside the window. */
  days: number;
  /** ISO bounds of the cell's recorded rows; null when none carried a usable timestamp. */
  firstSeen: string | null;
  lastSeen: string | null;
  /** Depth range over the cell's integer-depth rows; null when every row was blind or the cell is drift. */
  depthMin: number | null;
  depthMax: number | null;
  /** Target range over the cell's integer-target rows; null when every row was blind or the cell is drift. */
  targetMin: number | null;
  targetMax: number | null;
  /** Allow range over the cell's rows; null on the drift cell. */
  allowMin: number | null;
  allowMax: number | null;
  /** Up to MAX_CELL_SAMPLES recorded bodies on the unrecognized cell, scrubbed and capped; empty on typed cells. */
  samples: string[];
}

/** Window totals over every well-formed QUEUE_GATE row — context quoted on cell prompts, never cells. */
export interface QueueGateTotals {
  /** All grammar-valid QUEUE_GATE rows inside the window (cells plus open ticks). */
  ticks: number;
  /** Of those, rows recording allow=0 — depth at/over target, the gate's designed full state. */
  allowZero: number;
}

export interface QueueGateFold {
  cells: QueueGateCell[];
  /** Timestamped rows that fail the event shape or carry an unparseable stamp, plus QUEUE_GATE rows with an empty body. */
  malformedLines: number;
  totals: QueueGateTotals;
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
 * route-journal-backlog.ts and the other dispatch-events.log folds
 * apply to this journal.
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
/** The writer's verb token — only QUEUE_GATE rows fold; every other kind is another feed's evidence. */
const VERB = 'QUEUE_GATE';
/**
 * The pinned body grammar, anchored, matched against the text after the
 * QUEUE_GATE verb: 'allow=<int> depth=<int|None> target=<int|None>
 * src=<word>'. allow is always an integer in the writer's contract
 * (max(0, …) and restock's min(allow, want≥0)); depth and target render
 * 'None' when queue_gate.read_gate's inputs were unreadable.
 */
const GATE = /^allow=(\d+) depth=(\d+|None) target=(\d+|None) src=([a-z0-9][a-z0-9-]*)$/;

interface ParsedRow {
  ms: number;
  /** 'cell' for starved/thin/blind, 'open' for well-formed non-adverse ticks, 'drift' for grammar misses. */
  kind: 'cell' | 'open' | 'drift';
  /** The cell kind for 'cell' rows; 'unrecognized' for drift; null on open rows. */
  detail: QueueGateKind | 'unrecognized' | null;
  allow: number | null;
  depth: number | null;
  target: number | null;
  /** The recorded body after the verb — kept verbatim (bounded) as drift evidence. */
  body: string;
}

/**
 * Parse one journal line's post-timestamp remainder into a gate row.
 * Returns null when the line is not a QUEUE_GATE row at all, 'malformed'
 * when the QUEUE_GATE body is empty, and a ParsedRow otherwise — typed
 * for the pinned grammar, 'unrecognized' detail for a body outside it.
 */
function parseRow(rest: string, ms: number): ParsedRow | 'malformed' | null {
  const sp = rest.indexOf(' ');
  const verb = sp === -1 ? rest : rest.slice(0, sp);
  if (verb !== VERB) return null;
  const body = sp === -1 ? '' : rest.slice(sp + 1);
  // A bare verb or a whitespace-only body is corrupt content — the same
  // malformed accounting the sibling folds apply to empty bodies.
  if (body.trim() === '') return 'malformed';

  const drift = (): ParsedRow =>
    ({ ms, kind: 'drift', detail: 'unrecognized', allow: null, depth: null, target: null, body });

  const m = GATE.exec(body);
  if (m === null) return drift();
  const allow = Number.parseInt(m[1]!, 10);
  const depth = m[2] === 'None' ? null : Number.parseInt(m[2]!, 10);
  const target = m[3] === 'None' ? null : Number.parseInt(m[3]!, 10);
  // Blind first: a row that cannot see the queue cannot be classified
  // starved or thin, whatever its allow says.
  const detail: QueueGateKind | null =
    depth === null || target === null ? 'blind'
      : depth < QUEUE_GATE_STARVED_DEPTH ? 'starved'
        : depth * 2 < target ? 'thin'
          : null;
  return {
    ms,
    kind: detail === null ? 'open' : 'cell',
    detail,
    allow, depth, target, body,
  };
}

interface Acc {
  rows: number;
  days: Set<string>;
  depthMin: number | null;
  depthMax: number | null;
  targetMin: number | null;
  targetMax: number | null;
  allowMin: number | null;
  allowMax: number | null;
  samples: string[];
  firstMs: number | null;
  lastMs: number | null;
}

const newAcc = (): Acc => ({
  rows: 0, days: new Set(),
  depthMin: null, depthMax: null, targetMin: null, targetMax: null,
  allowMin: null, allowMax: null, samples: [], firstMs: null, lastMs: null,
});

const minmax = (acc: 'depthMin' | 'depthMax' | 'targetMin' | 'targetMax' | 'allowMin' | 'allowMax',
  cur: number | null, value: number | null): number | null => {
  if (value === null) return cur;
  if (cur === null) return value;
  return acc.endsWith('Min') ? Math.min(cur, value) : Math.max(cur, value);
};

/** Record one row: bump tallies, keep bounded distinct samples on drift, track the UTC day and time bounds. */
const touch = (acc: Acc, ms: number, row: ParsedRow): void => {
  acc.rows += 1;
  acc.days.add(dayOfMs(ms));
  acc.depthMin = minmax('depthMin', acc.depthMin, row.depth);
  acc.depthMax = minmax('depthMax', acc.depthMax, row.depth);
  acc.targetMin = minmax('targetMin', acc.targetMin, row.target);
  acc.targetMax = minmax('targetMax', acc.targetMax, row.target);
  acc.allowMin = minmax('allowMin', acc.allowMin, row.allow);
  acc.allowMax = minmax('allowMax', acc.allowMax, row.allow);
  if (row.kind === 'drift' && acc.samples.length < MAX_CELL_SAMPLES && !acc.samples.includes(row.body)) {
    acc.samples.push(row.body === '' ? '(none)' : fieldText(row.body, MAX_SAMPLE_CHARS));
  }
  acc.firstMs = acc.firstMs === null ? ms : Math.min(acc.firstMs, ms);
  acc.lastMs = acc.lastMs === null ? ms : Math.max(acc.lastMs, ms);
};

function cellOf(key: string, kind: QueueGateDetail, acc: Acc): QueueGateCell {
  return {
    cellKey: key,
    kind,
    rows: acc.rows,
    days: acc.days.size,
    firstSeen: acc.firstMs === null ? null : new Date(acc.firstMs).toISOString(),
    lastSeen: acc.lastMs === null ? null : new Date(acc.lastMs).toISOString(),
    depthMin: acc.depthMin,
    depthMax: acc.depthMax,
    targetMin: acc.targetMin,
    targetMax: acc.targetMax,
    allowMin: acc.allowMin,
    allowMax: acc.allowMax,
    samples: acc.samples,
  };
}

/**
 * Pure: fold one journal tail into per-kind gate cells plus window
 * totals. Only QUEUE_GATE rows inside [nowMs - windowHours, nowMs]
 * count; other event kinds, out-of-window rows and malformed bodies are
 * skipped. Well-formed open ticks accumulate into totals only — the
 * designed full and adequately-fed states are context, never cells.
 */
export function foldQueueGateEvents(
  text: string,
  nowMs: number,
  windowHours: number,
): QueueGateFold {
  const since = nowMs - windowHours * 3_600_000;
  const fold: QueueGateFold = {
    cells: [],
    malformedLines: 0,
    totals: { ticks: 0, allowZero: 0 },
  };
  const typed = new Map<QueueGateKind, Acc>();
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
    if (ms < since || ms > nowMs) continue;
    const parsed = parseRow(rest, ms);
    if (parsed === 'malformed') { fold.malformedLines += 1; continue; }
    if (parsed === null) continue;

    // Every grammar-valid row is a gate tick for the window totals —
    // cells and open rows alike; allowZero marks the designed-full share.
    if (parsed.kind !== 'drift') {
      fold.totals.ticks += 1;
      if (parsed.allow === 0) fold.totals.allowZero += 1;
    }

    if (parsed.kind === 'open') continue;
    if (parsed.kind === 'drift') {
      touch(drift, parsed.ms, parsed);
      continue;
    }

    // kind 'cell' rows always carry a QueueGateKind detail — 'open'
    // and 'drift' continued above — so the cast narrows the union.
    const key = parsed.detail as QueueGateKind;
    let acc = typed.get(key);
    if (acc === undefined) {
      acc = newAcc();
      typed.set(key, acc);
    }
    touch(acc, parsed.ms, parsed);
  }

  const cells: QueueGateCell[] = [];
  for (const [key, acc] of typed.entries()) {
    cells.push(cellOf(key, key, acc));
  }
  if (drift.rows > 0) {
    cells.push(cellOf('fleet:unrecognized', 'unrecognized', drift));
  }

  fold.cells = cells.sort((a, b) => b.rows - a.rows || b.days - a.days || a.cellKey.localeCompare(b.cellKey));
  return fold;
}

// ---------------------------------------------------------------------------
// Cells — recurring evidence only
// ---------------------------------------------------------------------------

/**
 * Pure: cells whose recorded gate evidence reaches the recurring bars —
 * every kind needs enough recorded ticks across enough distinct UTC
 * days (the same row/day bars the sibling lane-level cells apply; the
 * gate emits one row per tick, so the day bar is what separates a
 * sustained condition from a single incident). Sorted by row count
 * descending — the most persistent patterns first — then day count,
 * then cell key.
 */
export function queueGateCells(fold: QueueGateFold): QueueGateCell[] {
  return fold.cells
    .filter((cell) => cell.rows >= QUEUE_GATE_MIN_ROWS && cell.days >= QUEUE_GATE_MIN_DAYS)
    .sort((a, b) => b.rows - a.rows || b.days - a.days || a.cellKey.localeCompare(b.cellKey));
}

// ---------------------------------------------------------------------------
// Item builders
// ---------------------------------------------------------------------------

const EVIDENCE = 'The evidence is dispatch-events.log at the root of the fleet runs directory (~/.ashlr-runs or $ASHLR_RUNS_DIR) — the runs-ROOT append-only journal contrib/mac/dispatchd.py\'s ev() writes each adapt tick (contrib/mac/restock.py, branch-gardener.py and the worktree pruners share the stream for their own verdicts), a different stream from queue/dispatch-events.log (planner events: LEADER, GUARDIAN, AUTOAUTHOR, QUEUE_* steers). Every tick dispatchd.py reads queue_gate.read_gate(Q) — the admission.json cap, ready.tsv\'s rows and router-queue.md\'s RETIRED ids — falls back to a direct queue_gate.allowance() call when read_gate reports depth=None, and records QUEUE_GATE allow=<n> depth=<n|None> target=<n|None> src=dispatchd: allowance() counts distinct non-retired, well-formed ready.tsv ids as depth (PARKED- rows excluded), computes target as max(8, (5*cap+1)//2) and allow as max(0, target - depth). The gate computation, the fallback order and the ev() call are pinned, Security-reviewed ops machinery in contrib/mac that agents never edit live.';

const PINNED_NOTE = ' contrib/mac/dispatchd.py, contrib/mac/queue_gate.py and contrib/mac/restock.py are pinned dispatcher machinery: a fix there needs Security review and re-pin before install — prefer evidence-backed changes in this repository\'s src/ where the cause lives (the queue producers\' specs and hints, the ready-row writers, the router weight and outcome folds, the queue-capacity evidence readers), and document pinned-side findings for the owner rather than working around them.';

const NO_CHANGE = 'If the window has rolled forward, the pattern traced to deliberate operator state (a maintenance window, a since-landed supply or queue repair, a cap retune), this checkout is not the fleet repository the journal describes, or the cause is pinned/host-side machinery — report no-change and name the evidence.';

const boundNote = (lowerBound: boolean): string =>
  lowerBound ? ' The journal tail was truncated at the bounded read, so these counts cover only the retained window — a lower bound, not the full window.' : '';

function seenText(cell: QueueGateCell): string {
  if (cell.firstSeen === null || cell.lastSeen === null) return '';
  return cell.firstSeen === cell.lastSeen
    ? ` Recorded ${cell.firstSeen}.`
    : ` Recorded ${cell.firstSeen} through ${cell.lastSeen}.`;
}

function rangesText(cell: QueueGateCell): string {
  const parts: string[] = [];
  if (cell.depthMin !== null && cell.depthMax !== null) {
    parts.push(cell.depthMin === cell.depthMax
      ? `depth ${cell.depthMin}`
      : `depth ranged ${cell.depthMin} to ${cell.depthMax}`);
  }
  if (cell.targetMin !== null && cell.targetMax !== null) {
    parts.push(cell.targetMin === cell.targetMax
      ? `target ${cell.targetMin}`
      : `target ranged ${cell.targetMin} to ${cell.targetMax}`);
  }
  if (cell.allowMin !== null && cell.allowMax !== null) {
    parts.push(cell.allowMin === cell.allowMax
      ? `allow ${cell.allowMin}`
      : `allow ranged ${cell.allowMin} to ${cell.allowMax}`);
  }
  return parts.length === 0 ? '' : ` Recorded ${parts.join(', ')}.`;
}

function samplesText(cell: QueueGateCell): string {
  return cell.samples.length === 0 ? '' : ` Recorded body sample(s): ${cell.samples.map((s) => `'${s}'`).join(', ')}.`;
}

function totalsText(totals: QueueGateTotals): string {
  if (totals.ticks === 0) return '';
  return ` The window held ${totals.ticks} grammar-valid QUEUE_GATE tick(s); ${totals.allowZero} of them recorded allow=0 — depth at or over target, the gate's designed full state, quoted as context only.`;
}

/** What each kind means and where to hunt — keyed by kind. */
const KIND_TEXT: Record<QueueGateDetail, { what: string; meaning: string; hunt: string }> = {
  starved: {
    what: 'ready-queue starvation',
    meaning: 'the ready queue kept running below the gate\'s own minimum buffer — depth under 8, the floor allowance() computes as max(8, (5*cap+1)//2), on tick after tick across distinct UTC days',
    hunt: 'read the supply side first — the queue producers\' specs and hints (queuegen output, router-queue writers, the self-supply feeds recut-feed.py/salvage-feed.py and sync-router-queue.py under contrib/mac), then cross-reference the downstream starvation evidence this repository already folds: empty-gate\'s SKIPPED_EMPTY job outcomes, the unfed-lane reports and the lane-capacity SLOTS cells. A depth of 0 is ambiguous by contract — allowance() counts 0 for a genuinely empty ready.tsv and for one rd() could not read — so check whether the starved ticks coincide with ready.tsv or queue-dir read failures before claiming starvation. Recurring thin-then-empty stretches mean producers cannot keep the buffer filled: fix what lives here (producer specs, hints, evidence readers), report pinned-side causes',
  },
  thin: {
    what: 'ready-queue under-target runs',
    meaning: 'the ready queue kept running below half its computed target — depth*2 under target on tick after tick across distinct UTC days while staying at or above the 8-row floor, so the buffer the gate sizes for the live cap never fills',
    hunt: 'same supply-side hunt as the starved cell, one level up: check whether producers are capped, held or simply out-produced — queuegen volume, self-supply --cap behaviour, lane holds in queue/status.json and HOLD — and whether the under-target depth actually starves lanes downstream (empty-gate SKIPPED_EMPTY rows, unfed lanes) or just sits as an unfilled buffer the slot targets do not need. If lanes stay fed, the thin buffer is designed slack, not a defect — say so with the evidence rather than filing work',
  },
  blind: {
    what: 'gate-blind ticks',
    meaning: 'QUEUE_GATE rows keep recording depth=None or target=None — the state queue_gate.read_gate returns when its inputs (admission.json\'s cap, ready.tsv, router-queue.md\'s RETIRED scan) cannot be read, so allow collapses to 0 and producers are blocked blind',
    hunt: 'note the pinned-writer nuance first: dispatchd\'s own ev() line resolves read_gate\'s blind state through the allowance() fallback before logging, so int-only rows are its shape — depth=None rows mean a different writer reached the journal (restock.py\'s stderr contract prints exactly this shape) or the emit path changed, which is itself the finding. Then check the queue inputs under ~/.ashlr-runs/queue — admission.json present and valid, ready.tsv readable, router-queue.md parseable — and whether blind ticks cluster around maintenance windows or restarts. The inputs are host-side state outside this repository: verify, document, and report rather than patching around it',
  },
  unrecognized: {
    what: 'unrecognized QUEUE_GATE rows',
    meaning: 'QUEUE_GATE rows keep landing outside the writer\'s pinned body grammar — pinned-writer drift (a new emit shape, a reworded tail, a new src token) or journal corruption the fold refuses to classify',
    hunt: 'read the recorded body samples and diff them against contrib/mac/dispatchd.py\'s ev("QUEUE_GATE …") call site and contrib/mac/queue_gate.py\'s return contract — a new legitimate emit shape means the pinned grammar in this feed (and any sibling reader of the journal) needs the new shape added deliberately, never guessed; corruption means the journal writer itself is suspect, which is pinned-side evidence to report',
  },
};

function queueGatePrompt(cell: QueueGateCell, totals: QueueGateTotals, lowerBound: boolean): string {
  const text = KIND_TEXT[cell.kind];
  const recurring = `${cell.rows} recorded tick(s)`;
  const drift = cell.kind === 'unrecognized'
    ? ' The recorded bodies sit outside the writer\'s pinned grammar — pinned-writer drift or journal corruption, never silently classified.'
    : '';
  const blind = cell.kind === 'blind'
    ? ' A blind row cannot see the queue at all — its allow=0 blocked producers without any depth evidence.'
    : '';
  const starvedZero = cell.kind === 'starved' && cell.depthMin === 0
    ? ' Depth 0 rows are ambiguous by contract: allowance() counts 0 for an empty ready.tsv and for one rd() could not read.'
    : '';
  return [
    `Phantom's dispatcher keeps recording QUEUE_GATE '${cell.kind}' verdicts — ${recurring} spanning ${cell.days} UTC day(s) inside the window, the self-improvement work this backlog exists for.`,
    '',
    `Each row is dispatchd's own per-tick record of the ready-queue gate: ${text.meaning}.${drift}${blind}${starvedZero}${seenText(cell)}${rangesText(cell)}${samplesText(cell)}${totalsText(totals)}${boundNote(lowerBound)}`,
    '',
    EVIDENCE,
    '',
    `Find which side owns the recurring ${text.what} before changing anything: ${text.hunt}. Fix what lives here — the queue producers' specs and hints, the ready-row writers, the router weight and outcome folds, or the queue-capacity evidence readers themselves. ${PINNED_NOTE}`,
    '',
    `If the window has rolled forward, the pattern traced to deliberate operator state, this checkout is not the fleet repository the journal describes, or the cause is pinned/host-side machinery — report no-change and name the evidence. ${NO_CHANGE}`,
  ].join('\n');
}

const KIND_TITLE: Record<QueueGateDetail, string> = {
  starved: 'The ready queue keeps running below the gate\'s minimum buffer',
  thin: 'The ready queue keeps running under half its gate target',
  blind: 'QUEUE_GATE rows keep reporting the gate blind',
  unrecognized: 'Unrecognized QUEUE_GATE rows keep landing in the dispatch journal',
};

function queueGateItem(cell: QueueGateCell, totals: QueueGateTotals, repo: string, truncated: boolean): CloudBacklogItem {
  return {
    id: `fleet-queue-gate-${sha(`queue-gate:${cell.cellKey}`)}`,
    title: KIND_TITLE[cell.kind].slice(0, MAX_TITLE_CHARS),
    prompt: queueGatePrompt(cell, totals, truncated),
    area: 'queue-gate',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for the dispatch-events journal's recurring QUEUE_GATE
 * cells. Total: any read or fold failure yields no items rather than
 * throwing into discovery.
 */
export async function queueGateBacklogItems(opts: QueueGateItemsOptions): Promise<CloudBacklogItem[]> {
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
    const windowHours = opts.windowHours ?? QUEUE_GATE_WINDOW_HOURS;
    const path = opts.journalPath ?? join(runsDir, QUEUE_GATE_EVENTS_RELATIVE);
    const tail = await readLedgerTail(path, QUEUE_GATE_TAIL_BYTES);
    if (tail.state !== 'read') return [];
    const fold = foldQueueGateEvents(tail.text, nowMs, windowHours);
    const cells = queueGateCells(fold);
    if (cells.length === 0) return [];
    const limit = Math.max(1, Math.min(opts.limit ?? QUEUE_GATE_MAX_ITEMS, QUEUE_GATE_ITEM_HARD_MAX));
    return cells.slice(0, limit).map((cell) => queueGateItem(cell, fold.totals, repo, tail.truncated));
  } catch {
    return [];
  }
}
