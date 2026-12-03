/**
 * restock-run-backlog.ts — fold the restock queue producer's per-run
 * RESTOCK verdicts into the improvement backlog.
 *
 * Source: the runs-ROOT append-only journal
 * `<runsDir>/dispatch-events.log` — the file contrib/mac/restock.py
 * appends one summary row to at the end of every mutating --apply run
 * (dispatchd.py's ev(), self-supply.py, branch-gardener.py,
 * wt_closed_prune.py, reap-one.sh, archive-reap.sh and
 * devin-overage-stop.py share the same runs-root stream for their own
 * verdicts; queue/dispatch-events.log is the planner journal, a
 * different stream).
 *
 * contrib/mac/restock.py is the fleet's deterministic queue producer:
 * dispatchd invokes it through restock.sh once per tick
 * (tick_phase "restock") when a lane's ready.tsv depth reads under
 * 3x its free slots — or mergerate-parked rows stand — and the queue
 * gate's allowance is nonzero, and selfrun.sh runs it on its own
 * schedule (that path's failures are selfrun-backlog's evidence, its
 * side log selfrun/restock.out). Each run it reads
 * queue/router-queue.md's READY lines and queue/ready.tsv's PARKED
 * rows, computes a per-lane need (3x free slots, --per-lane override),
 * and walks the candidates through market ranking, dedupe, pin and
 * precheck gates into per-lane picks bounded by need — then trims the
 * picks to the queue gate's allowance twice (once before ready.lock,
 * once inside it after unparks spend budget first), rewrites
 * router-queue.md's CLAIMED/HOLD-SECURITY/DONE-NOOP/PARKED-DEP marks,
 * appends the survivors to ready.tsv and claimed.tsv, and logs:
 *
 *   RESTOCK queued <n> (<lane>=<count>,...) bold=<frac> sec=<n> unpark=<n> parked_dep=<n>
 *
 * `queued` is len(out) — the jobs that actually landed as new claims
 * after every trim; the parenthetical is each CODEX lane's pick count
 * BEFORE any gate trim (picks are bounded by need, never by the gate,
 * so their sum can exceed queued); `bold` is the READY stock's
 * bet=bold share measured before this run's rewrites (0.00 on an
 * empty stock — the writer's own "starved, not satisfied" read, so a
 * zero is ambiguous between no stock and no bold lines); `sec` is the
 * READY lines this run parked HOLD-SECURITY (pinned surfaces —
 * .github, publish.sh, dispatchd, git-safe, scrub, reap — which never
 * return to READY); `unpark` is the dep-gate unparks applied and
 * `parked_dep` the new PARKED-DEP rows appended (the per-job twins of
 * these counts are parked-dep-backlog's evidence).
 *
 * Until now the family had no reader: the queue-gate fold owns the
 * gate's own allow/depth/target readings, ready-skip owns the
 * per-candidate skip verdicts, parked-dep owns the dep-gate rows,
 * empty-gate owns the jobs.jsonl skipped_empty twins, and
 * selfrun-backlog owns the wrapper's nonzero exits — none reads the
 * producer's own per-run outcome line, so a producer that kept
 * out-picking the gate's allowance, a READY stock that stayed under
 * the writer's bold floor, and pinned-surface lines that kept being
 * minted into permanent HOLD-SECURITY rows never became work.
 *
 * Honesty rules this feed keeps:
 *  - Read-only, bounded: the journal is read through readLedgerTail at
 *    RESTOCK_RUN_TAIL_BYTES (the same 8 MiB the sibling fleet folds
 *    read this log at); a truncated tail is stated in every prompt as
 *    a lower bound, never hidden.
 *  - Only mutating runs write: an allow=0 gate exits before any work,
 *    a run with nothing to claim, hold, unpark or park exits before
 *    the write, and --dry-run prints JSON and writes nothing — so
 *    each row is one run that changed the queue, and a lane's or the
 *    fleet's ABSENCE of rows is ambiguous (gate-full, nothing to do,
 *    or never triggered), never a census. queued=0 rows are still
 *    evidence: the run mutated the queue (holds, unparks, parked
 *    deps, done-noops or dedupe marks) but claimed nothing.
 *  - queued <= picks always: out is built only from picks and can
 *    only shrink through the gate trims, so a row whose queued count
 *    exceeds its pick sum is outside the writer's contract — it lands
 *    in the unrecognized drift cell with the other grammar misses,
 *    never silently classified.
 *  - Per-kind cells, recurring evidence only: a cell emits only when
 *    its qualifying rows reach RESTOCK_RUN_MIN_ROWS recorded runs AND
 *    RESTOCK_RUN_MIN_DAYS distinct UTC days inside the window — the
 *    same bars the sibling fleet folds apply; one bad afternoon is an
 *    incident, not a pattern.
 *  - added evidence is quoted, not asserted: the line records counts,
 *    never reasons — a trimmed pick may be a designed depth ceiling,
 *    a bold=0.00 read may be an empty stock, and a sec count names no
 *    jobs (their identities live in router-queue.md's HOLD-SECURITY
 *    rows). Prompts quote the tallies and send the hunt to the
 *    sibling evidence rather than claiming a defect.
 *  - Prefix-scoped drift: only rows opening with the 'RESTOCK '
 *    family prefix (or the bare token) are this feed's evidence.
 *    Timestamped rows outside it are other feeds' evidence or another
 *    writer's verdicts and are skipped, never counted malformed.
 *    Family rows with an empty body count malformed; family bodies
 *    outside the pinned grammar — including impossible count
 *    relations — land in the single 'fleet:unrecognized' drift cell
 *    with bounded scrubbed samples.
 *  - The log's local wall-time stamps carry no zone; reading them as
 *    UTC keeps every row on one clock — the same convention the
 *    sibling dispatch-events.log folds apply to this journal.
 *  - Fleet machinery only: the journal describes this install's
 *    queue machinery and carries no repo column, so items emit only
 *    when the backlog target's repository name is 'phantom' — the
 *    same last-segment rule the sibling fleet-evidence sources
 *    apply. Dedup is downstream: the item id hashes the cell kind
 *    (never counts or timestamps), so a refresh re-derives the same
 *    id while the pattern persists and a quiet window simply stops
 *    re-adding.
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { readLedgerTail } from '../router/outcomes.js';
import { scrubSecrets } from '../util/scrub.js';

/** Items one call may emit; cells are bounded by kind diversity (four). */
export const RESTOCK_RUN_MAX_ITEMS = 10;
const RESTOCK_RUN_ITEM_HARD_MAX = 25;
/** Evidence window: the sibling fleet-evidence convention. */
export const RESTOCK_RUN_WINDOW_HOURS = 168;
/**
 * Bounded tail of the append-only journal — the same 8 MiB the sibling
 * fleet folds (route-journal, lane-capacity, disk-guard, queue-gate,
 * ready-skip, devin-route, reap-timeout, codex-local-health,
 * self-supply) read this log at. At the producer's tick cadence that
 * covers days of mutating runs; prompts state any truncation as a
 * lower bound.
 */
export const RESTOCK_RUN_TAIL_BYTES = 8 * 1024 * 1024;
/** Qualifying rows a kind cell needs inside the window before it can emit… */
export const RESTOCK_RUN_MIN_ROWS = 3;
/** …across at least this many distinct UTC days (the sibling folds' generic bars). */
export const RESTOCK_RUN_MIN_DAYS = 2;
/** Recorded drift rows the unrecognized cell needs inside the window. */
export const RESTOCK_RUN_MIN_DRIFT_ROWS = 3;
/**
 * The writer's own bold floor: restock.py's BOLD_MIN — under it the
 * READY stock reads prefer_bold and bold picks sort first. The RESTOCK
 * row records the pre-run census to %.2f, so borderline reads are
 * rounded; the cell compares the recorded value, and prompts state
 * the rounding.
 */
export const RESTOCK_BOLD_FLOOR = 0.3;
/** Journal path under the runs dir: the runs-ROOT file restock.py appends to (never queue/dispatch-events.log, a different stream). */
export const RESTOCK_EVENTS_RELATIVE = 'dispatch-events.log';
/** The fleet's own repository label: queue evidence is this install's machinery, never another target's. */
const FLEET_REPO_NAME = 'phantom';
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** Distinct body samples quoted on the unrecognized cell before the remainder is summarized. */
const MAX_CELL_SAMPLES = 3;
/** Per-sample character cap inside a prompt. */
const MAX_SAMPLE_CHARS = 160;
/** Lane token inside the picks parenthetical — the fleet's lane naming ([a-z0-9-], bounded). */
const LANE_TOKEN = '[a-z0-9][a-z0-9-]{0,63}';

const fieldText = (value: string, max: number): string =>
  scrubSecrets(value).replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, max);

export interface RestockRunItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Runs dir holding dispatch-events.log; $ASHLR_RUNS_DIR wins when absolute, else ~/.ashlr-runs. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Evidence window in hours (default RESTOCK_RUN_WINDOW_HOURS). */
  windowHours?: number;
  /** Journal override (default: <runsDir>/dispatch-events.log). */
  journalPath?: string;
  /** Most items one call emits (default RESTOCK_RUN_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Clock anchoring the window (default: now). */
  now?: Date;
}

/** The cell-forming verdict kind; 'unrecognized' is the drift bucket. */
export type RestockRunKind = 'gate-trimmed' | 'bold-starved' | 'sec-held';
export type RestockRunDetail = RestockRunKind | 'unrecognized';

export interface RestockRunCell {
  /** The kind itself — 'fleet:unrecognized' on the drift cell. */
  cellKey: string;
  kind: RestockRunDetail;
  /** Contributing rows: qualifying runs on typed cells, drift rows on the unrecognized cell. */
  runs: number;
  /** Distinct UTC days the cell's rows span inside the window. */
  days: number;
  /** ISO bounds of the cell's recorded rows; null when none carried a usable timestamp. */
  firstSeen: string | null;
  lastSeen: string | null;
  /** gate-trimmed tallies: summed per-lane picks, summed queued claims and summed picks-minus-queued across the cell's rows (zero elsewhere). */
  picksTotal: number;
  queuedTotal: number;
  trimmedTotal: number;
  /** bold-starved tallies: under-floor rows, the nonzero-bold subset, the possibly-empty-stock zero reads, and the recorded range (zero/null elsewhere). */
  underFloor: number;
  underFloorNonzero: number;
  zeroReads: number;
  boldMin: number | null;
  boldMax: number | null;
  /** sec-held tallies: summed security holds and the largest single-run count (zero elsewhere). */
  secTotal: number;
  secMax: number;
  /** Up to MAX_CELL_SAMPLES recorded bodies on the drift cell, scrubbed and capped; empty on typed cells. */
  samples: string[];
}

export interface RestockRunFold {
  cells: RestockRunCell[];
  /**
   * Structurally broken timestamped rows, family rows with an empty
   * body, rows whose stamp fails the calendar check, and family rows
   * whose counts violate the writer's contract (queued above the pick
   * sum, a repeated lane key, a bold read above 1). Timestamped rows
   * outside the 'RESTOCK ' family prefix are other feeds' evidence and
   * are never counted here.
   */
  malformedLines: number;
  /** Well-formed RESTOCK rows inside the window — the mutating-run census the cells slice. */
  runs: number;
  /** Window totals quoted as prompt context, never cells by themselves. */
  queuedTotal: number;
  picksTotal: number;
  trimmedRuns: number;
  trimmedTotal: number;
  underFloorRuns: number;
  nonzeroUnderRuns: number;
  zeroReads: number;
  boldMin: number | null;
  boldMax: number | null;
  secRuns: number;
  secTotal: number;
  unparkTotal: number;
  parkedDepTotal: number;
}

/** The repository name the fleet machinery records: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

const sha = (value: string): string => createHash('sha256').update(value).digest('hex').slice(0, 16);

const dayOfMs = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

/**
 * The log's local wall-time stamps carry no zone; reading them as UTC
 * keeps every row on one clock — the same convention the sibling
 * dispatch-events.log folds apply to this journal.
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
/**
 * This feed's family prefix: the writer's line opens 'RESTOCK
 * queued …' — uppercase verb, so it never collides with the
 * lowercase free-form lines (codex-local health) or the other
 * uppercase families the sibling folds own. The bare token 'RESTOCK'
 * counts as family too (an empty-body corrupt row); 'RESTOCKfoo'
 * does not — the space (or end-of-line) boundary keeps lookalike
 * prefixes out.
 */
const FAMILY_HEAD = 'RESTOCK ';
/**
 * The pinned body grammar, anchored, matched against the whole
 * post-timestamp remainder:
 * 'RESTOCK queued <n> (<lane>=<count>,...) bold=<frac> sec=<n>
 * unpark=<n> parked_dep=<n>'. The lane pairs are the writer's
 * ', '.join('%s=%d') render over the CODEX lane list — every lane
 * present, zeros included, in the writer's order; bold is the
 * writer's %.2f census render. Semantic contract checks that the
 * regex cannot express (queued above the pick sum, a repeated lane
 * key, bold above 1) are applied by parseRow and land in drift.
 */
const GRAMMAR = new RegExp(
  '^RESTOCK queued (\\d+) \\(([^)]*)\\) bold=(\\d+\\.\\d{2}) sec=(\\d+) unpark=(\\d+) parked_dep=(\\d+)$',
);
/** One '<lane>=<count>' pair inside the picks parenthetical. */
const LANE_PAIR = new RegExp(`^(${LANE_TOKEN})=(\\d+)$`);

interface ParsedRow {
  ms: number;
  /** 'cell' for the pinned grammar plus contract, 'drift' for family bodies outside it. */
  kind: 'cell' | 'drift';
  /** The recorded fields on 'cell' rows; null on drift. */
  queued: number | null;
  picksTotal: number;
  bold: number | null;
  sec: number | null;
  unpark: number | null;
  parkedDep: number | null;
  /** The recorded remainder — kept verbatim (bounded) as drift evidence. */
  body: string;
}

/**
 * Parse one journal line's post-timestamp remainder into a restock
 * run row. Returns null when the line is not this feed's evidence at
 * all (every other event and lowercase line belongs to another
 * feed), and a ParsedRow for family rows — typed for the pinned
 * grammar and contract, 'drift' kind for a body outside it. Family
 * rows with an empty body return 'malformed'.
 */
function parseRow(rest: string, ms: number): ParsedRow | 'malformed' | null {
  const isFamily = rest === 'RESTOCK' || rest.startsWith(FAMILY_HEAD);
  if (!isFamily) return null;
  const body = rest === 'RESTOCK' ? '' : rest.slice(FAMILY_HEAD.length);
  // A bare family token or a whitespace-only tail is corrupt content —
  // the same malformed accounting the sibling folds apply to empty bodies.
  if (body.trim() === '') return 'malformed';

  const drift = (): ParsedRow =>
    ({ ms, kind: 'drift', queued: null, picksTotal: 0, bold: null, sec: null, unpark: null, parkedDep: null, body: rest });

  const m = GRAMMAR.exec(rest);
  if (m === null) return drift();
  const queued = Number(m[1]);
  const bold = Number(m[3]);
  const sec = Number(m[4]);
  const unpark = Number(m[5]);
  const parkedDep = Number(m[6]);
  // Counts are small tallies; an unsafe integer is outside the
  // contract, same as the impossible relations checked below.
  if (![queued, sec, unpark, parkedDep].every(Number.isSafeInteger)) return drift();
  // The writer's %.2f census of a fraction can never exceed 1.00; a
  // higher read is outside the contract, same as a bad lane pair.
  if (bold > 1) return drift();

  // The picks parenthetical: '<lane>=<count>' pairs joined by ', '.
  // The writer emits every CODEX lane once in order; an empty
  // parenthetical, a malformed pair, a repeated lane key or a
  // non-canonical separator is outside the pinned shape.
  const inner = m[2]!;
  const picks = new Map<string, number>();
  let picksTotal = 0;
  for (const pair of inner.split(', ')) {
    const pm = LANE_PAIR.exec(pair);
    if (pm === null || picks.has(pm[1]!)) return drift();
    const count = Number(pm[2]);
    if (!Number.isSafeInteger(count)) return drift();
    picks.set(pm[1]!, count);
    picksTotal += count;
  }
  if (picks.size === 0 || !Number.isSafeInteger(picksTotal)) return drift();
  // out is built only from picks and can only shrink through the
  // gate trims, so queued can never exceed the pick sum — a row
  // claiming otherwise is outside the writer's contract.
  if (queued > picksTotal) return drift();

  return { ms, kind: 'cell', queued, picksTotal, bold, sec, unpark, parkedDep, body: rest };
}

interface CellAcc {
  runs: number;
  days: Set<string>;
  firstMs: number | null;
  lastMs: number | null;
  picksTotal: number;
  queuedTotal: number;
  trimmedTotal: number;
  underFloor: number;
  underFloorNonzero: number;
  zeroReads: number;
  boldMin: number | null;
  boldMax: number | null;
  secTotal: number;
  secMax: number;
  samples: string[];
}

const newCellAcc = (): CellAcc => ({
  runs: 0, days: new Set(), firstMs: null, lastMs: null,
  picksTotal: 0, queuedTotal: 0, trimmedTotal: 0,
  underFloor: 0, underFloorNonzero: 0, zeroReads: 0,
  boldMin: null, boldMax: null,
  secTotal: 0, secMax: 0, samples: [],
});

const touchSeen = (acc: CellAcc, ms: number): void => {
  acc.days.add(dayOfMs(ms));
  acc.firstMs = acc.firstMs === null ? ms : Math.min(acc.firstMs, ms);
  acc.lastMs = acc.lastMs === null ? ms : Math.max(acc.lastMs, ms);
};

function cellOf(kind: RestockRunDetail, acc: CellAcc): RestockRunCell {
  return {
    cellKey: kind === 'unrecognized' ? 'fleet:unrecognized' : kind,
    kind,
    runs: acc.runs,
    days: acc.days.size,
    firstSeen: acc.firstMs === null ? null : new Date(acc.firstMs).toISOString(),
    lastSeen: acc.lastMs === null ? null : new Date(acc.lastMs).toISOString(),
    picksTotal: acc.picksTotal,
    queuedTotal: acc.queuedTotal,
    trimmedTotal: acc.trimmedTotal,
    underFloor: acc.underFloor,
    underFloorNonzero: acc.underFloorNonzero,
    zeroReads: acc.zeroReads,
    boldMin: acc.boldMin,
    boldMax: acc.boldMax,
    secTotal: acc.secTotal,
    secMax: acc.secMax,
    samples: acc.samples,
  };
}

/**
 * Pure: fold one journal tail into per-kind verdict cells plus the
 * drift cell and the window totals. Only family rows inside
 * [nowMs - windowHours, nowMs] count; other event kinds,
 * out-of-window rows and malformed bodies are skipped or counted
 * malformed per the header's rules.
 */
export function foldRestockRunEvents(
  text: string,
  nowMs: number,
  windowHours: number,
): RestockRunFold {
  const since = nowMs - windowHours * 3_600_000;
  const fold: RestockRunFold = {
    cells: [],
    malformedLines: 0,
    runs: 0,
    queuedTotal: 0,
    picksTotal: 0,
    trimmedRuns: 0,
    trimmedTotal: 0,
    underFloorRuns: 0,
    nonzeroUnderRuns: 0,
    zeroReads: 0,
    boldMin: null,
    boldMax: null,
    secRuns: 0,
    secTotal: 0,
    unparkTotal: 0,
    parkedDepTotal: 0,
  };
  const cells = new Map<RestockRunKind, CellAcc>();
  const drift = newCellAcc();
  const accFor = (kind: RestockRunKind): CellAcc => {
    let acc = cells.get(kind);
    if (acc === undefined) {
      acc = newCellAcc();
      cells.set(kind, acc);
    }
    return acc;
  };

  for (const line of text.split('\n')) {
    const m = LINE.exec(line);
    if (m === null) {
      // A timestamped row that fails the event shape is corrupt; unrelated
      // non-event text (a partial append) is simply not evidence.
      if (/^\d{4}-\d{2}-\d{2} /.test(line)) fold.malformedLines += 1;
      continue;
    }
    const ms = eventMs(m[1]!, m[2]!);
    if (!Number.isFinite(ms)) { fold.malformedLines += 1; continue; }
    if (ms < since || ms > nowMs) continue;
    const rest = m[3]!;

    const parsed = parseRow(rest, ms);
    if (parsed === 'malformed') { fold.malformedLines += 1; continue; }
    if (parsed === null) continue;

    if (parsed.kind === 'drift') {
      drift.runs += 1;
      touchSeen(drift, ms);
      if (drift.samples.length < MAX_CELL_SAMPLES && !drift.samples.includes(parsed.body)) {
        drift.samples.push(fieldText(parsed.body, MAX_SAMPLE_CHARS));
      }
      continue;
    }

    // kind 'cell' rows always carry the recorded fields — 'drift'
    // continued above — so the nullables narrow on the grammar.
    const queued = parsed.queued!;
    const picksTotal = parsed.picksTotal;
    const bold = parsed.bold!;
    const sec = parsed.sec!;
    const unpark = parsed.unpark!;
    const parkedDep = parsed.parkedDep!;

    fold.runs += 1;
    fold.queuedTotal += queued;
    fold.picksTotal += picksTotal;
    fold.unparkTotal += unpark;
    fold.parkedDepTotal += parkedDep;
    fold.boldMin = fold.boldMin === null ? bold : Math.min(fold.boldMin, bold);
    fold.boldMax = fold.boldMax === null ? bold : Math.max(fold.boldMax, bold);

    // gate-trimmed: the pick sum exceeded what the run's allowance
    // admitted — demand the gate denied this run.
    if (picksTotal > queued) {
      const trimmed = picksTotal - queued;
      fold.trimmedRuns += 1;
      fold.trimmedTotal += trimmed;
      const acc = accFor('gate-trimmed');
      acc.runs += 1;
      touchSeen(acc, ms);
      acc.picksTotal += picksTotal;
      acc.queuedTotal += queued;
      acc.trimmedTotal += trimmed;
    }

    // bold-starved: the READY stock's bet=bold census read under the
    // writer's own floor. 0.00 reads may be empty-stock censuses —
    // tracked separately so prompts never overclaim.
    if (bold < RESTOCK_BOLD_FLOOR) {
      fold.underFloorRuns += 1;
      if (bold === 0) fold.zeroReads += 1;
      else fold.nonzeroUnderRuns += 1;
      const acc = accFor('bold-starved');
      acc.runs += 1;
      touchSeen(acc, ms);
      acc.underFloor += 1;
      if (bold === 0) acc.zeroReads += 1;
      else acc.underFloorNonzero += 1;
      acc.boldMin = acc.boldMin === null ? bold : Math.min(acc.boldMin, bold);
      acc.boldMax = acc.boldMax === null ? bold : Math.max(acc.boldMax, bold);
    }

    // sec-held: the run parked READY lines as HOLD-SECURITY — pinned
    // surfaces that never return to the pool.
    if (sec > 0) {
      fold.secRuns += 1;
      fold.secTotal += sec;
      const acc = accFor('sec-held');
      acc.runs += 1;
      touchSeen(acc, ms);
      acc.secTotal += sec;
      if (sec > acc.secMax) acc.secMax = sec;
    }
  }

  const out: RestockRunCell[] = [];
  for (const kind of ['gate-trimmed', 'bold-starved', 'sec-held'] as const) {
    const acc = cells.get(kind);
    if (acc !== undefined) out.push(cellOf(kind, acc));
  }
  if (drift.runs > 0) out.push(cellOf('unrecognized', drift));
  fold.cells = out.sort((a, b) => b.runs - a.runs || b.days - a.days || a.cellKey.localeCompare(b.cellKey));
  return fold;
}

// ---------------------------------------------------------------------------
// Cells — recurring evidence only
// ---------------------------------------------------------------------------

/**
 * Pure: cells whose recorded verdict evidence reaches the recurring
 * bars — the kind's qualifying rows need enough recorded runs and
 * enough distinct UTC days (one bad afternoon is an incident, not a
 * pattern). The drift cell emits on the same row/day bars as the
 * sibling folds. Sorted by run count descending — the most persistent
 * patterns first — then day count, then cell key.
 */
export function restockRunCells(fold: RestockRunFold): RestockRunCell[] {
  return fold.cells
    .filter((cell) => {
      if (cell.kind === 'unrecognized') {
        return cell.runs >= RESTOCK_RUN_MIN_DRIFT_ROWS && cell.days >= RESTOCK_RUN_MIN_DAYS;
      }
      return cell.runs >= RESTOCK_RUN_MIN_ROWS && cell.days >= RESTOCK_RUN_MIN_DAYS;
    })
    .sort((a, b) => b.runs - a.runs || b.days - a.days || a.cellKey.localeCompare(b.cellKey));
}

// ---------------------------------------------------------------------------
// Item builders
// ---------------------------------------------------------------------------

const EVIDENCE = 'The evidence is dispatch-events.log at the root of the fleet runs directory (~/.ashlr-runs or $ASHLR_RUNS_DIR) — the runs-ROOT append-only journal contrib/mac/restock.py appends to at the end of every mutating run (contrib/mac/dispatchd.py\'s ev(), self-supply.py, branch-gardener.py, wt_closed_prune.py, reap-one.sh, archive-reap.sh and devin-overage-stop.py share the same stream for their own verdicts), a different stream from queue/dispatch-events.log (planner events) and queue/lane-target-changes.log. restock.py is the fleet\'s deterministic queue producer: dispatchd invokes it through restock.sh once per tick (tick_phase "restock") when a lane\'s ready.tsv depth reads under 3x its free slots — or mergerate-parked rows stand — and the queue gate\'s allowance is nonzero, and selfrun.sh also runs it on its own schedule. Each run it reads queue/router-queue.md\'s READY lines and queue/ready.tsv\'s PARKED rows, computes a per-lane need (3x free slots, --per-lane override), walks candidates through market ranking, dedupe, pin and precheck gates into per-lane picks bounded by need, trims the picks to the queue gate\'s allowance twice (once before ready.lock, once inside it after unparks spend budget first), rewrites router-queue.md\'s CLAIMED/HOLD-SECURITY/DONE-NOOP/PARKED-DEP marks, appends survivors to ready.tsv and claimed.tsv, and logs one RESTOCK queued <n> (<lane>=<count>,...) bold=<frac> sec=<n> unpark=<n> parked_dep=<n> row. queued is the jobs that landed as new claims after every trim; the parenthetical is each lane\'s pick count BEFORE any gate trim; bold is the READY stock\'s bet=bold share before this run\'s rewrites (0.00 on an empty stock — the writer\'s own "starved, not satisfied" read); sec is the READY lines parked HOLD-SECURITY this run (pinned surfaces that never return to READY); unpark is dep-gate unparks applied and parked_dep the new PARKED-DEP rows. Only mutating runs write: an allow=0 gate exits before any work, a run with nothing to claim, hold, unpark or park exits before the write, and --dry-run prints JSON and writes nothing — each row is one run that changed the queue, and absent rows are ambiguous (gate-full, nothing to do, or never triggered), never a census.';

const PINNED_NOTE = ' contrib/mac/restock.py, restock.sh, queue_gate.py, launch_precheck.py, work_market.py and the queue scripts they share are pinned ops machinery (sha-pinned through selfrun.sh): a fix there (the pick pipeline, the gate trims, the HOLD-SECURITY mark, the RESTOCK line itself) needs Security review and re-pin before install — prefer evidence-backed changes in this repository\'s src/ where the cause lives (the queue producers\' specs and hints, the router weight and outcome folds, the lane-admission and market evidence readers), and document pinned-side findings for the owner rather than working around them.';

const NO_CHANGE = 'If the window has rolled forward, the pattern traced to deliberate operator state (a since-retuned queue-gate target, a since-landed supply or routing repair, a since-taught pin boundary, a feeder since disabled or re-pinned), this checkout is not the fleet repository the journal describes, or the cause is pinned/host-side machinery — report no-change and name the evidence.';

const boundNote = (lowerBound: boolean): string =>
  lowerBound ? ' The journal tail was truncated at the bounded read, so these counts cover only the retained window — a lower bound, not the full window.' : '';

function seenText(cell: RestockRunCell): string {
  if (cell.firstSeen === null || cell.lastSeen === null) return '';
  return cell.firstSeen === cell.lastSeen
    ? ` Recorded ${cell.firstSeen}.`
    : ` Recorded ${cell.firstSeen} through ${cell.lastSeen}.`;
}

function fleetText(fold: RestockRunFold): string {
  if (fold.runs === 0) return '';
  return ` The window holds ${fold.runs} recorded mutating run(s) — ${fold.queuedTotal} job(s) claimed against ${fold.picksTotal} pick(s) (${fold.trimmedRuns} run(s) trimmed ${fold.trimmedTotal} pick(s)), ${fold.underFloorRuns} run(s) under the bold floor (${fold.nonzeroUnderRuns} nonzero, ${fold.zeroReads} zero reads), ${fold.secRuns} run(s) holding ${fold.secTotal} security line(s), ${fold.unparkTotal} dep unparks and ${fold.parkedDepTotal} new parked-dep rows.`;
}

function samplesText(cell: RestockRunCell): string {
  return cell.samples.length === 0 ? '' : ` Recorded body sample(s): ${cell.samples.map((s) => `'${s}'`).join(', ')}.`;
}

/** What each kind means and where to hunt — keyed by kind. */
const KIND_TEXT: Record<RestockRunDetail, { what: string; meaning: string; hunt: string }> = {
  'gate-trimmed': {
    what: 'restock runs whose picks exceeded the queue gate\'s allowance',
    meaning: 'the producer picked more jobs than the run\'s allowance admitted — demand the queue gate denied, recorded as the pick sum minus the claimed count',
    hunt: 'decide whether the gate\'s depth target sits below what the lanes need or whether the picks were candidates the gate rightly held: queue_gate.allowance computes allow = max(0, target - depth) with target = max(8, (5*cap+1)//2) — a designed ceiling, not a defect by itself. Join the queue-gate fold\'s cells for the depth/target/blind readings around the same window, the lane-capacity and unfed cells for whether lanes were actually starving while picks were denied, and the launch evidence (jobs.jsonl outcomes, ready.tsv CLAIMED rows) for whether claimed work was converting. If depth sat near target and launches kept up, the trim is the gate working as designed — the recurring pattern then argues the target band itself is the ceiling to examine (pinned-side queue_gate.py math, documented for the owner). If picks were dominated by candidates that kept failing downstream (empty, reverted, dup-pr), the producer\'s pick quality is the src/-side fix — the skip reasons live in restock\'s discarded stdout on the dispatchd path, but the CLAIMED/DONE-NOOP/PARKED marks in router-queue.md and the jobs.jsonl outcomes name what actually ran',
  },
  'bold-starved': {
    what: 'restock runs whose READY stock read under the bold floor',
    meaning: 'the READY stock\'s bet=bold share stayed under the writer\'s own 0.30 floor (BOLD_MIN) across distinct UTC days — the queue\'s work mix skewed non-bold, or the stock itself was empty',
    hunt: 'split the two readings before changing anything: zero reads (bold=0.00) may be empty-stock censuses — the writer reads 0.0 when no READY lines exist, which is a supply-gap signal (join the queue-gate starved cells, the unfed feed\'s cells and self-supply\'s gap cells for whether producers were producing at all); nonzero under-floor reads mean stock existed but skewed non-bold — producers stopped minting bet=bold work or bold rows are being consumed faster than minted (check whether launched jobs carried bet=bold and how they resolved in jobs.jsonl, and whether queuegen specs and backlog prompts still stamp the flag). The fleet\'s stated direction keeps at least 30% of READY stock bold; a chronic under-floor stock starves the ambitious end of the queue. Note the recorded value is %.2f-rounded, so reads at exactly 0.30 are at-floor, not under',
  },
  'sec-held': {
    what: 'restock runs that parked READY lines as HOLD-SECURITY',
    meaning: 'producers keep minting READY lines that touch pinned surfaces — each becomes a permanent HOLD-SECURITY row that never returns to the READY pool',
    hunt: 'count the standing HOLD-SECURITY rows in queue/router-queue.md for the accumulated dead weight, then trace which producers keep minting them: the SEC pattern covers .github paths, publish.sh, dispatchd, git-safe, scrub and reap mentions (negated mentions are stripped first) — queuegen specs, backlog item prompts, recut and salvage feeds are the src/-side suspects; each new hold means a spec taught agents to request work the pin boundary forbids. The holds themselves are correct — the recurring minting is the waste: fix the upstream spec or prompt that keeps emitting pinned-surface work, or document for the owner if the boundary itself needs revisiting (pinned-side)',
  },
  unrecognized: {
    what: 'unrecognized RESTOCK journal rows',
    meaning: 'RESTOCK-prefixed rows keep landing outside the writer\'s pinned grammar or count contract — pinned-writer drift (a reworded tail, a new emit shape, an added field, an impossible count relation) or journal corruption the fold refuses to classify',
    hunt: 'read the recorded body samples and diff them against contrib/mac/restock.py\'s RESTOCK queued <n> (<lane>=<count>,...) bold=<frac> sec=<n> unpark=<n> parked_dep=<n> format — a new legitimate emit shape means the pinned grammar in this feed (and any sibling reader of the journal) needs the new shape added deliberately, never guessed; a queued-above-picks or repeated-lane row means the writer\'s own accounting broke, which is pinned-side evidence to report',
  },
};

function restockRunPrompt(cell: RestockRunCell, fold: RestockRunFold, lowerBound: boolean): string {
  const text = KIND_TEXT[cell.kind];
  const recurring = cell.kind === 'unrecognized'
    ? `${cell.runs} recorded row(s)`
    : `${cell.runs} recorded run(s)`;
  const drift = cell.kind === 'unrecognized'
    ? ' The recorded bodies sit outside the writer\'s pinned grammar or count contract — pinned-writer drift or journal corruption, never silently classified.'
    : '';
  const lowerBoundNote = cell.kind === 'unrecognized'
    ? ''
    : ' Each row is one mutating run\'s verdict — runs that found nothing to do or hit an allow=0 gate exit before the write, so these rows are a lower bound on the producer\'s activity (a quiet stretch may be a full queue or an untriggered tick, not idleness) and say nothing about runs that never happened.';
  const tally = cell.kind === 'gate-trimmed'
    ? ` Across them the producer picked ${cell.picksTotal} job(s) and claimed ${cell.queuedTotal} — ${cell.trimmedTotal} pick(s) denied by the allowance.`
    : cell.kind === 'bold-starved'
      ? ` Under-floor reads: ${cell.underFloor} — ${cell.underFloorNonzero} with nonzero bold (recorded range ${cell.boldMin ?? 'unknown'}–${cell.boldMax ?? 'unknown'}) and ${cell.zeroReads} zero reads that may be empty-stock censuses rather than proven zero-bold stock.`
      : cell.kind === 'sec-held'
        ? ` The runs held ${cell.secTotal} security line(s) in total, up to ${cell.secMax} in one run — each a permanent HOLD-SECURITY row.`
        : '';
  return [
    `Phantom's restock queue producer keeps recording '${cell.kind}' verdicts — ${recurring} spanning ${cell.days} UTC day(s) inside the window, the self-improvement work this backlog exists for.`,
    '',
    `Each row is the producer's own per-run record of what it converted, held and parked: ${text.meaning}.${drift}${tally}${lowerBoundNote}${seenText(cell)}${fleetText(fold)}${samplesText(cell)}${boundNote(lowerBound)}`,
    '',
    EVIDENCE,
    '',
    `Find which side owns the recurring ${text.what} before changing anything: ${text.hunt}. Fix what lives here — the queue producers' specs and hints, the router weight and outcome folds, or the lane-admission and market evidence readers themselves. ${PINNED_NOTE}`,
    '',
    `If the window has rolled forward, the pattern traced to deliberate operator state, this checkout is not the fleet repository the journal describes, or the cause is pinned/host-side machinery — report no-change and name the evidence. ${NO_CHANGE}`,
  ].join('\n');
}

const KIND_TITLE: Record<RestockRunDetail, string> = {
  'gate-trimmed': 'Restock keeps out-picking the queue gate\'s allowance',
  'bold-starved': 'Restock keeps reading a READY stock under the bold floor',
  'sec-held': 'Restock keeps parking minted lines as HOLD-SECURITY',
  unrecognized: 'Unrecognized RESTOCK rows keep landing in the dispatch journal',
};

function restockRunItem(cell: RestockRunCell, fold: RestockRunFold, repo: string, truncated: boolean): CloudBacklogItem {
  return {
    id: `fleet-restock-run-${sha(`restock-run:${cell.cellKey}`)}`,
    title: KIND_TITLE[cell.kind].slice(0, MAX_TITLE_CHARS),
    prompt: restockRunPrompt(cell, fold, truncated),
    area: 'restock-run',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for the dispatch-events journal's recurring restock
 * run-verdict cells. Total: any read or fold failure yields no items
 * rather than throwing into discovery.
 */
export async function restockRunBacklogItems(opts: RestockRunItemsOptions): Promise<CloudBacklogItem[]> {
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
    const windowHours = opts.windowHours ?? RESTOCK_RUN_WINDOW_HOURS;
    const path = opts.journalPath ?? join(runsDir, RESTOCK_EVENTS_RELATIVE);
    const tail = await readLedgerTail(path, RESTOCK_RUN_TAIL_BYTES);
    if (tail.state !== 'read') return [];
    const fold = foldRestockRunEvents(tail.text, nowMs, windowHours);
    const cells = restockRunCells(fold);
    if (cells.length === 0) return [];
    const limit = Math.max(1, Math.min(opts.limit ?? RESTOCK_RUN_MAX_ITEMS, RESTOCK_RUN_ITEM_HARD_MAX));
    return cells.slice(0, limit).map((cell) => restockRunItem(cell, fold, repo, tail.truncated));
  } catch {
    return [];
  }
}
