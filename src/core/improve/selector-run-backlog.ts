/**
 * selector.log run journal → self-improvement backlog items.
 *
 * `phm select schedule --write` installs the ai.ashlr.phm.selector
 * launchd agent (src/core/routing/selector-schedule.ts), which runs
 * `node <phm> select --json` every hour and points BOTH
 * StandardOutPath and StandardErrorPath at
 * <runs>/selector/selector.log. Until now the file's only writer-side
 * reference was the plist itself — nothing read it back. Every sibling
 * feed covers a durable journal the pass leaves behind —
 * selectorPicksBacklogItems folds selector/picks.jsonl's funded picks
 * against the jobs ledger, pickGradeBacklogItems folds whether grades
 * land, pickAccuracyBacklogItems folds the grades' verdicts — but the
 * run journal itself, the only record of what each hourly pass
 * PRINTED and how it DIED, had no reader. A selector whose candidate
 * file went missing (`error: candidate file unavailable` every hour),
 * whose bus post kept failing, whose grading kept reading a withheld
 * jobs ledger, or whose process kept crashing before it could print
 * its result looked identical to a healthy one: picks.jsonl simply
 * stopped growing and every downstream fold read the silence as
 * "nothing to compare".
 *
 * selectorRunBacklogItems folds the bounded selector.log tail into
 * discoverBacklog. Cells key on the failure detail — a recurring
 * diagnostic signature, a bus-post status, a grading-ledger state, a
 * truncation flag, or a pool shape — and emit at the sibling
 * recurring bar of three recorded occurrences.
 *
 * Honesty rules, same as every other backlog source — with one
 * structural difference this journal forces:
 *  - Read-only. selector.log is read once through readLedgerTail's
 *    bounded no-follow tail; nothing is written and no network is
 *    touched. Missing, non-file or unreadable evidence yields no
 *    items — the whole feed IS the run record, so a withheld log
 *    means unknown, never a fabricated adverse cell.
 *  - THE LOG CARRIES NO TIMESTAMPS. launchd appends raw stdout and
 *    stderr; neither the result JSON nor the error lines stamp a
 *    time. Recurrence is therefore counted in PASS SLOTS, not days:
 *    each completed pass appends exactly one result record (or, on
 *    failure, diagnostic lines), so the retained tail's event stream
 *    is the hourly tick record itself. The window is the last
 *    SELECTOR_RUN_WINDOW_EVENTS events — 168 slots, the same 7-day
 *    horizon the sibling feeds apply, since the standing schedule
 *    fires once an hour. A diagnostic block that merges several
 *    crashed passes still counts each recorded signature occurrence,
 *    so a multi-day crash loop cannot hide inside one block; and a
 *    recovered selector pushes old evidence out of the window at the
 *    same hourly cadence the writers run on.
 *  - Rows count only under the writer's contract. A completed pass is
 *    one JSON line whose schema is routing.selector.v1
 *    (SELECTOR_SCHEMA), dryRun !== true (a manual dry run writes
 *    nothing and proves nothing about the standing agent), and whose
 *    considered/rejected/skipped/picks fields are the numbers
 *    rankCandidates records. Diagnostic evidence is the non-indented
 *    output lines between records — `error: <msg>` from the CLI's own
 *    error channel and the headline lines of uncaught exceptions or
 *    usage text — while indented continuation lines (stack frames,
 *    code context) never count: they cannot be attributed to one
 *    pass. Malformed lines are skipped, never guessed; a JSON-looking
 *    line that fails the schema check degrades to a diagnostic
 *    signature like any other unrecognized output.
 *  - Recurring means recorded three times: a cell emits only at
 *    SELECTOR_RUN_MIN_EVENTS occurrences inside the window — three
 *    failed passes, three adverse verdicts, three sightings of one
 *    signature. A single crash, one busy-error hour or a transient
 *    bus hiccup stays below the bar.
 *  - The journal describes this install's selector machinery and
 *    carries no repository column, so items emit only when the
 *    backlog's repo name is the fleet's own — the same rule every
 *    sibling fleet-evidence source applies.
 *  - Truncation is stated, never hidden: when the bounded tail cuts
 *    older rows, every prompt says the counts are a lower bound.
 *  - Dedup is downstream: the item id hashes the cell family plus
 *    its key and the repository — never the counts — so a refresh
 *    re-derives the same id while the condition persists and a
 *    quiet window simply stops re-adding.
 *  - Every emitted prompt keeps the evidence framing: counts are
 *    quoted only as recorded, signature text is scrubbed, flattened,
 *    digit-folded and capped, the writer is named as the pinned
 *    launchd unit and src/cli/select.ts, and the brief keeps the
 *    usual no-change escape.
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { readLedgerTail } from '../router/outcomes.js';
import { SELECTOR_SCHEMA } from '../routing/selector.js';
import { scrubSecrets } from '../util/scrub.js';

/** Items one call may emit; the cell set is small and closed. */
export const SELECTOR_RUN_BACKLOG_MAX_ITEMS = 8;
const SELECTOR_RUN_BACKLOG_ITEM_HARD_MAX = 25;
/**
 * Bounded tail of the append-only run journal. One result record is a
 * few KiB (up to --top picks with READY lines embedded); 168 hourly
 * slots need roughly a megabyte, so 4 MiB retains the whole window
 * plus months of diagnostic spew — prompts state any truncation as a
 * lower bound.
 */
export const SELECTOR_RUN_TAIL_BYTES = 4 * 1024 * 1024;
/**
 * The pass-slot window: 168 events approximates the sibling feeds'
 * 7-day horizon because the standing schedule fires once an hour.
 * Events are completed-pass records and diagnostic blocks in tail
 * order — the only clock this journal keeps.
 */
export const SELECTOR_RUN_WINDOW_EVENTS = 168;
/** A cell emits only at this many recorded occurrences inside the window. */
export const SELECTOR_RUN_MIN_EVENTS = 3;
/** The fleet's own repository label: selector evidence is this install's machinery, never another target's. */
const FLEET_REPO_NAME = 'phantom';
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** Diagnostic signatures are unbounded stderr text; scrub, flatten, fold digits and cap. */
const MAX_SIGNATURE_CHARS = 120;

export interface SelectorRunItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Runs dir holding selector/selector.log; $ASHLR_RUNS_DIR wins when set. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Run-journal override (default: <runsDir>/selector/selector.log). */
  logPath?: string;
  /** Injected journal text (tests); skips the log read when set — null means missing. */
  logText?: string | null;
  /** Pass-slot window in events (default SELECTOR_RUN_WINDOW_EVENTS). */
  windowEvents?: number;
  /** Most items one call emits (default SELECTOR_RUN_BACKLOG_MAX_ITEMS, hard-capped). */
  limit?: number;
}

/** The repository name both vocabularies record: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const sha = (value: string): string => createHash('sha256').update(value).digest('hex').slice(0, 16);

// ---------------------------------------------------------------------------
// Fold — the run journal's pass records and diagnostic blocks
// ---------------------------------------------------------------------------

/** One completed `phm select --json` pass, reduced to the verdict fields the fold reads. */
export interface SelectorRunPass {
  /** Candidates the ranker considered (parsed rows plus minted friction candidates). */
  considered: number;
  /** Candidate rows the parser rejected as malformed or duplicate. */
  rejected: number;
  /** Considered candidates already present in picks.jsonl — fundedIds dedupe. */
  skipped: number;
  /** Picks the pass funded (result.picks length after ranking). */
  picks: number;
  /** Bus-inbox post status: posted|duplicate|skipped on success, the failure vocabulary otherwise. */
  bus: string | null;
  /** syncPickGrades' ledger read state plus its own 'error' — null when the pass recorded none. */
  gradingState: string | null;
  /** True when the jobs or picks tail was truncated — deferred picks may never grade. */
  gradingTruncated: boolean;
}

/**
 * One event slot in the journal's pass stream: either a completed pass
 * record or a diagnostic block — the maximal run of non-record lines
 * between two records (or the file edges). A block may merge several
 * consecutive failed passes' output; its per-signature occurrence
 * counts keep that from hiding the recurrence.
 */
export type SelectorRunEvent =
  | ({ kind: 'pass' } & SelectorRunPass)
  | {
      kind: 'diag';
      /** Non-blank lines in the block, record-shaped or not. */
      lines: number;
      /** Normalized headline signature → occurrence count inside this block. */
      signatures: Map<string, number>;
    };

export interface SelectorRunFold {
  /** Pass records and diagnostic blocks in tail order — the pass-slot stream the window slides over. */
  events: SelectorRunEvent[];
}

/** Bus-inbox post statuses that mean the planner was never told about the picks. */
const BUS_FAILURES = new Set(['invalid', 'unavailable', 'retryable', 'full', 'conflict']);
/** syncPickGrades states that mean the jobs-ledger tail could not be read as evidence. */
const GRADING_FAILURES = new Set(['missing', 'unreadable', 'not-file', 'too-large', 'error']);

/**
 * Diagnostic signature: scrub secrets, flatten to one line, fold digit
 * runs to '#' so per-pass pids, exit codes, timestamps and numeric id
 * suffixes cannot split one recurring failure into many cells —
 * letter-different subjects still sign distinctly — and cap. Indented
 * lines never reach this — stack frames and code context are not pass
 * verdicts.
 */
function signatureOf(line: string): string {
  const flat = scrubSecrets(line.trim()).replace(/\s+/g, ' ');
  return (flat.replace(/\d+/g, '#') || '(blank)').slice(0, MAX_SIGNATURE_CHARS);
}

/**
 * Pure: fold one selector.log tail into the pass-slot event stream.
 * Contract pass records are routing.selector.v1 JSON lines with
 * dryRun !== true; everything else non-blank between them is
 * diagnostic output. Diagnostic signatures count only non-indented
 * lines — the headline of each error or crash — while indented
 * continuation lines (stack frames) are skipped without breaking the
 * block, so one stack trace stays one block and N merged crash loops
 * still tally N headline occurrences.
 */
export function foldSelectorRunLog(text: string): SelectorRunFold {
  const events: SelectorRunEvent[] = [];
  let diagLines: string[] = [];
  let diagSignatures = new Map<string, number>();

  const flushDiag = (): void => {
    if (diagLines.length === 0) return;
    events.push({ kind: 'diag', lines: diagLines.length, signatures: diagSignatures });
    diagLines = [];
    diagSignatures = new Map();
  };
  const pushDiag = (line: string): void => {
    diagLines.push(line);
    // Only non-indented headlines sign — a line whose first character
    // is whitespace is stack-frame or code context.
    if (line[0] !== ' ' && line[0] !== '\t') {
      const sig = signatureOf(line);
      diagSignatures.set(sig, (diagSignatures.get(sig) ?? 0) + 1);
    }
  };

  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let row: unknown;
    try { row = JSON.parse(line); } catch { row = undefined; }
    if (isRecord(row) && row['schema'] === SELECTOR_SCHEMA) {
      // A manual --dry-run pass writes a record but proves nothing about
      // the standing agent — it is skipped entirely, never diagnostic.
      if (row['dryRun'] === true) continue;
      const considered = row['considered'];
      const rejected = row['rejected'];
      const skipped = row['skipped'];
      // The writer always emits the three counters as numbers; a record
      // that lost them is not a pass verdict — it degrades to diagnostic.
      if (
        typeof considered !== 'number' || !Number.isFinite(considered) || considered < 0
        || typeof rejected !== 'number' || !Number.isFinite(rejected) || rejected < 0
        || typeof skipped !== 'number' || !Number.isFinite(skipped) || skipped < 0
      ) {
        pushDiag(line);
        continue;
      }
      flushDiag();
      const grading = isRecord(row['grading']) ? row['grading'] : null;
      const picks = Array.isArray(row['picks']) ? row['picks'].length : 0;
      events.push({
        kind: 'pass',
        considered: Math.floor(considered),
        rejected: Math.floor(rejected),
        skipped: Math.floor(skipped),
        picks,
        bus: typeof row['bus'] === 'string' && row['bus'] !== '' ? row['bus'] : null,
        gradingState: grading !== null && typeof grading['state'] === 'string' ? grading['state'] : null,
        gradingTruncated: grading !== null && (grading['jobsTruncated'] === true || grading['picksTruncated'] === true),
      });
      continue;
    }
    // Diagnostic output: every non-record line belongs to the current
    // block until the next contract pass record flushes it.
    pushDiag(line);
  }
  flushDiag();
  return { events };
}

// ---------------------------------------------------------------------------
// Cells — recurring evidence only
// ---------------------------------------------------------------------------

/** The closed set of adverse families a run-journal cell can name. */
export type SelectorRunFamily =
  | 'output'
  | 'bus'
  | 'grading-state'
  | 'grading-truncated'
  | 'empty-pool'
  | 'pool-exhausted'
  | 'pool-rejected';

/** One emitted recurring cell: family plus its recorded key and tallies. */
export interface SelectorRunCell {
  family: SelectorRunFamily;
  /** The recorded detail: a diagnostic signature, a bus status, a grading state, or a fixed pool tag. */
  key: string;
  /** Recorded occurrences inside the window (signature hits or adverse passes). */
  count: number;
  /** Distinct pass slots contributing — pass records for verdict cells, diagnostic blocks for output cells. */
  slots: number;
  /** True when the bounded tail cut older events: counts are a lower bound. */
  lowerBound: boolean;
}

export interface SelectorRunWindowCounts {
  /** Pass records seen inside the window. */
  passes: number;
  /** Diagnostic blocks seen inside the window. */
  diagBlocks: number;
  /** Diagnostic lines inside those blocks (record-shaped or not). */
  diagLines: number;
}

/**
 * Pure: keep the last `windowEvents` pass slots and emit the cells
 * that meet the recurring bar. Window membership is positional — the
 * tail's own order is the only clock — so a signature, status or pool
 * shape must recur inside the retained horizon to count.
 */
export function selectorRunCells(
  fold: SelectorRunFold,
  opts: { windowEvents?: number; lowerBound?: boolean } = {},
): { cells: SelectorRunCell[]; window: SelectorRunWindowCounts } {
  const windowEvents = Math.max(1, opts.windowEvents ?? SELECTOR_RUN_WINDOW_EVENTS);
  const events = fold.events.slice(-windowEvents);
  const window: SelectorRunWindowCounts = { passes: 0, diagBlocks: 0, diagLines: 0 };

  interface Acc { count: number; slots: Set<number>; }
  const output = new Map<string, Acc>();
  const bus = new Map<string, Acc>();
  const gradingState = new Map<string, Acc>();
  const tally = (map: Map<string, Acc>, key: string, slot: number): void => {
    let acc = map.get(key);
    if (acc === undefined) { acc = { count: 0, slots: new Set() }; map.set(key, acc); }
    acc.count += 1;
    acc.slots.add(slot);
  };

  events.forEach((event, slot) => {
    if (event.kind === 'pass') {
      window.passes += 1;
      if (event.bus !== null && BUS_FAILURES.has(event.bus)) tally(bus, event.bus, slot);
      if (event.gradingState !== null && GRADING_FAILURES.has(event.gradingState)) tally(gradingState, event.gradingState, slot);
      return;
    }
    window.diagBlocks += 1;
    window.diagLines += event.lines;
    for (const [sig, n] of event.signatures) {
      let acc = output.get(sig);
      if (acc === undefined) { acc = { count: 0, slots: new Set() }; output.set(sig, acc); }
      acc.count += n;
      acc.slots.add(slot);
    }
  });

  const cells: SelectorRunCell[] = [];
  const lowerBound = opts.lowerBound === true;
  const push = (family: SelectorRunFamily, key: string, count: number, slots: number): void => {
    if (count < SELECTOR_RUN_MIN_EVENTS) return;
    cells.push({ family, key, count, slots, lowerBound });
  };
  for (const [sig, acc] of output) push('output', sig, acc.count, acc.slots.size);
  for (const [status, acc] of bus) push('bus', status, acc.count, acc.slots.size);
  for (const [state, acc] of gradingState) push('grading-state', state, acc.count, acc.slots.size);

  // Pass-verdict cells that key on a shape rather than a recorded detail.
  const truncSlots = new Set<number>();
  const emptySlots = new Set<number>();
  const exhaustedSlots = new Set<number>();
  const rejectedSlots = new Set<number>();
  let rejectedRows = 0;
  events.forEach((event, slot) => {
    if (event.kind !== 'pass') return;
    if (event.gradingTruncated) truncSlots.add(slot);
    if (event.considered === 0) emptySlots.add(slot);
    if (event.considered > 0 && event.skipped >= event.considered) exhaustedSlots.add(slot);
    if (event.rejected > 0) {
      rejectedRows += event.rejected;
      rejectedSlots.add(slot);
    }
  });
  push('grading-truncated', 'tail-truncated', truncSlots.size, truncSlots.size);
  push('empty-pool', 'no-candidates', emptySlots.size, emptySlots.size);
  push('pool-exhausted', 'all-funded', exhaustedSlots.size, exhaustedSlots.size);
  if (rejectedSlots.size >= SELECTOR_RUN_MIN_EVENTS) {
    cells.push({ family: 'pool-rejected', key: `rows-${rejectedRows}`, count: rejectedSlots.size, slots: rejectedSlots.size, lowerBound });
  }

  cells.sort((a, b) => b.count - a.count || a.family.localeCompare(b.family) || a.key.localeCompare(b.key));
  return { cells, window };
}

// ---------------------------------------------------------------------------
// Item builders
// ---------------------------------------------------------------------------

const NO_CHANGE = 'If the window has rolled forward, the passes since then completed cleanly, the journal tail was rotated or truncated past the retained bytes, the condition was a one-off manual run rather than the standing agent, or the cause is owner-only or pinned ops machinery (credentials, billing, the Security-reviewed launcher/dispatcher files under contrib/mac and ~/.ashlr-runs/bin) — report no-change and name the evidence.';

const EVIDENCE = 'The evidence is selector/selector.log under the fleet runs directory (~/.ashlr-runs or $ASHLR_RUNS_DIR): the ai.ashlr.phm.selector launchd agent (src/core/routing/selector-schedule.ts, installed by `phm select schedule --write`) runs `node <phm> select --json` hourly with StandardOutPath and StandardErrorPath both pointed at this file, so each pass appends one routing.selector.v1 result record — {schema, considered, rejected, skipped, picks, dryRun, bus, grading} — or, on failure, its stderr: `error: <msg>` lines from src/cli/select.ts or an uncaught exception\'s output. The sibling feeds read the durable journals the pass leaves — selector/picks.jsonl (selectorPicksBacklogItems), ~/.ashlr/picks/grades.jsonl and weights.json (pickGradeBacklogItems, pickAccuracyBacklogItems) — but nothing read this run journal, the only record of what each pass printed and how it died. The log carries no timestamps: launchd appends raw streams, so recurrence is counted in pass slots — the last 168 events, the hourly cadence\'s 7-day horizon — and diagnostic blocks merge consecutive failed passes while their per-signature occurrence counts keep the recurrence visible.';

const truncationNote = (cell: SelectorRunCell): string =>
  cell.lowerBound ? ' The bounded tail read cut older events, so the counts cover only the retained bytes — a lower bound.' : '';

const windowText = (window: SelectorRunWindowCounts): string =>
  ` Inside the retained window the journal recorded ${window.passes} completed pass(es) and ${window.diagBlocks} diagnostic block(s) (${window.diagLines} line(s)).`;

interface FamilyMeta {
  title: string;
  /** The opening claim sentence — what keeps happening. */
  lead: string;
  /** The diagnostic paragraph: where to look and what this repo owns. */
  diagnose: (key: string, cell: SelectorRunCell) => string;
}

const FAMILY_META: Record<SelectorRunFamily, FamilyMeta> = {
  output: {
    title: 'Selector passes keep logging diagnostic output',
    lead: 'Phantom\'s hourly selector keeps writing the same diagnostic output to its run journal — passes that never reach a clean result record.',
    diagnose: (key) => `Each occurrence is a recorded sighting of the signature '${key}' in selector/selector.log — the stderr side of \`phm select --json\` passes (an \`error:\` line from src/cli/select.ts, an uncaught exception's headline, or other non-indented output; indented stack frames never count). Find which pass path emits it: 'error: candidate file unavailable' means selector/candidates.jsonl went missing, unreadable or over the 8 MiB cap (readCapped in src/cli/select.ts); a usage block means the plist's arguments drifted from what parse() accepts; an exception headline names the throw — trace it through cmdSelect's reads (candidates, dispatch-events.log, metrics/jobs.jsonl, the red-master journal, the friction ledger, picks.jsonl) and writes (picks append, bus post, pick grading). Check whether the schedule itself is healthy — \`phm select --json\` by hand against the same runs dir reproduces the pass — and whether sibling feeds already name the same machinery. Fix what lives in this repository; if the cause is the pinned launchd unit, host state or owner-only — report no-change and name the evidence.`,
  },
  bus: {
    title: 'Selector passes keep failing to post selector.picks',
    lead: 'Phantom\'s hourly selector keeps funding picks whose selector.picks bus envelope never lands — the planner is never told the work exists.',
    diagnose: (key) => `Each row is a completed pass whose bus field recorded '${key}' — appendBusInbox (src/core/fleet/bus-inbox.ts) could not post the {from: selector, to: planner, kind: selector.picks} envelope, so the picks exist only in selector/picks.jsonl and the READY lines inside this log. '${key}' maps through the post path: invalid/retryable/full/conflict are store-side verdicts (malformed envelope, contended lock, capacity, cursor conflict), unavailable is the catch-all read/write failure. Check the bus inbox store's health — the same journal other fleet senders use — whether the selector's one-hour TTL envelope is being posted into a full or contended store, and whether the planner consumes picks through another channel that makes the post redundant. The funded picks still dedupe forever in picks.jsonl, so a systematic post failure silently retires candidates the planner never saw — the never-launched class in selectorPicksBacklogItems is the downstream symptom. Fix the post path or the store capacity this repository owns; if the bus store is pinned ops machinery — report no-change and name the evidence.`,
  },
  'grading-state': {
    title: 'Selector grading keeps reading the jobs ledger as unavailable',
    lead: 'Phantom\'s hourly selector keeps completing passes whose pick-grading step cannot read the jobs ledger — grades silently stop landing.',
    diagnose: (key) => `Each row is a completed pass whose grading.state recorded '${key}' — syncPickGrades (src/core/fleet/pick-grade-sync.ts) could not treat <runs>/metrics/jobs.jsonl as evidence: missing/unreadable/not-file/too-large are readLedgerTail's bounded-read verdicts, error is the sync's own catch. Until now the grades journal's readers were the grader itself and the pick-grade/pick-accuracy feeds — a pass that grades nothing looks like a quiet week to them until proven-ungraded picks accumulate. Check whether metrics/jobs.jsonl exists, is a regular file within the tail cap, and is readable by the launchd context — and whether the ledger moved, rotated or changed ownership. A 'missing' state on a fleet that should be journaling means the outcome memory itself is gone; every router outcome, skill nudge and grading fold degrades with it. Fix what this repository owns — the ledger path, the writer that should keep it, or the read bound; if the ledger's absence is correct (fresh install, journal retired) — report no-change and name the evidence.`,
  },
  'grading-truncated': {
    title: 'Selector grading keeps hitting truncated ledger tails',
    lead: 'Phantom\'s hourly selector keeps completing passes whose grading step reads truncated jobs or picks tails — the oldest funded picks can never grade.',
    diagnose: () => `Each row is a completed pass whose grading recorded jobsTruncated or picksTruncated — readLedgerTail kept only the bounded tail of metrics/jobs.jsonl or selector/picks.jsonl, so picks funded before the retained coverage start defer forever under the grader's coverage guard. Recurring truncation means the journals outgrew their read bounds: jobs.jsonl needs rotation or a larger ROUTER_OUTCOME_LEDGER_LIMIT, picks.jsonl needs the same treatment — check the tail sizes against the caps (ROUTER_OUTCOME_LEDGER_LIMIT in src/core/router/outcomes.js, SELECTOR_PICKS_TAIL_BYTES in src/core/improve/selector-picks-backlog.ts) and whether a rotation/compaction path exists that this fold should name. The pickGradeBacklogItems 'stranded' cell is the downstream symptom — proven-ungraded picks parked before the coverage horizon. Fix the bound or the rotation in this repository; if the truncation is correct retention policy — report no-change and name the evidence.`,
  },
  'empty-pool': {
    title: 'Selector keeps finding an empty candidate pool',
    lead: 'Phantom\'s hourly selector keeps completing passes that considered zero candidates — intake has had nothing to rank for days.',
    diagnose: () => `Each row is a completed pass whose considered field was 0 — parseCandidates read selector/candidates.jsonl (empty, missing rows, or every row rejected upstream of this count) and collectFrictionTop minted no RQ-FRICTION-* candidates from the friction ledger either, so the ranker had literally nothing to score and picks.jsonl stopped growing. Check who is supposed to write candidates.jsonl — docs/contracts/CONTRACT-SELECTOR.md defines the row shape but no in-repo producer was found; if the file is meant to be hand- or ops-fed, an empty pool may be legitimate quiet, but a fleet whose self-improvement intake has been empty for a week is worth naming. Check the friction ledger's open items too — frictionCandidate mints candidates only for top open items, so an empty or fully-absorbed ledger starves the pool the same way. If the empty pool is correct — report no-change and name the evidence.`,
  },
  'pool-exhausted': {
    title: 'Selector keeps finding every candidate already funded',
    lead: 'Phantom\'s hourly selector keeps completing passes where every considered candidate was already in picks.jsonl — the dedupe wall, not an empty pool.',
    diagnose: () => `Each row is a completed pass whose skipped field reached its considered count — candidates existed but fundedIds had already recorded every one of them, so open was empty and nothing new was funded. Unlike empty-pool this means the candidate file and friction minting are producing rows the selector has already funded: either the producers keep re-minting the same ids (a producer-side dedupe gap), or the pool genuinely holds only already-funded work and new candidates stopped arriving. Check selector/candidates.jsonl's recent rows against picks.jsonl ids, whether the friction ledger's RQ-FRICTION-* minting produces fresh ids as items close and reopen, and whether the candidate producers this repository owns are still emitting. A permanently exhausted pool means the selector's intake funnel is one-directional — work is funded but never replenished. Fix the producer dedupe or the pool source in this repository; if the exhaustion is correct — report no-change and name the evidence.`,
  },
  'pool-rejected': {
    title: 'Selector candidate file keeps carrying rejected rows',
    lead: 'Phantom\'s hourly selector keeps completing passes that reject candidate rows — the pool file is producing malformed or duplicate entries.',
    diagnose: (_key, cell) => `Each row is a completed pass whose rejected field was positive — ${cell.key} rejected row(s) recorded across the window. parseCandidates (src/core/routing/selector.ts) counts a row rejected when its JSON is malformed, its id fails the RQ-* shape, it duplicates an earlier id, or value/leverage/estMinutes/estUsage/repo/jobType/priority/scope fail the contract — never fatal, always counted. Recurring rejections mean whatever writes selector/candidates.jsonl is emitting rows the contract refuses: find the producer (hand edits, a fleet job, an ops script), check the rejected rows against the documented shape in docs/contracts/CONTRACT-SELECTOR.md, and whether the same ids keep re-appearing as duplicates the dedupe should have caught upstream. Fix the producer or the contract drift in this repository; if the rejections are correct refusals of genuinely bad rows — report no-change and name the evidence.`,
  },
};

function selectorRunPrompt(cell: SelectorRunCell, window: SelectorRunWindowCounts, repo: string): string {
  const meta = FAMILY_META[cell.family];
  const keyText = cell.family === 'output' ? ` Signature: '${cell.key}'.` : '';
  return [
    `${meta.lead} ${cell.count} recorded occurrence(s) inside the retained pass-slot window on ${repo}, the self-improvement work this backlog exists for.`,
    '',
    `The run journal recorded ${cell.count} occurrence(s) across ${cell.slots} distinct pass slot(s) for this cell.${keyText}${windowText(window)}${truncationNote(cell)}`,
    '',
    EVIDENCE,
    '',
    meta.diagnose(cell.key, cell),
    '',
    `Run the affected suite (test/improve-selector-run-backlog.test.ts, test/routing-selector.test.ts). ${NO_CHANGE}`,
  ].join('\n');
}

function selectorRunItem(cell: SelectorRunCell, window: SelectorRunWindowCounts, repo: string): CloudBacklogItem {
  const title = cell.family === 'output'
    ? `${FAMILY_META.output.title}: '${cell.key}'`.slice(0, MAX_TITLE_CHARS)
    : FAMILY_META[cell.family].title;
  return {
    id: `selector-run-${cell.family}-${sha(`selector-run:${cell.family}:${cell.key}:${repo.toLowerCase()}`)}`,
    title: title.slice(0, MAX_TITLE_CHARS),
    prompt: selectorRunPrompt(cell, window, repo),
    area: 'selector-run',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for the selector run journal's recurring adverse
 * cells. Total: any read or fold failure yields no items rather than
 * throwing into discovery — and a withheld log yields none either,
 * since the feed IS the run record.
 */
export async function selectorRunBacklogItems(opts: SelectorRunItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    if (!CLOUD_REPO_PATTERN.test(repo)) return [];
    const home = opts.homeDir ?? homedir();
    // Same precedence the sibling feeds apply: explicit dir, then a
    // non-empty ASHLR_RUNS_DIR, then ~/.ashlr-runs — an empty env value is
    // no dir at all, never the process cwd.
    const envRuns = process.env['ASHLR_RUNS_DIR']?.trim();
    const runsDir = opts.runsDir ?? (envRuns !== undefined && envRuns !== '' ? envRuns : join(home, '.ashlr-runs'));

    // The run journal is the primary evidence: missing or unreadable
    // means there is no pass record to judge — never a fabricated cell.
    let logText: string | null;
    let lowerBound = false;
    if (opts.logText !== undefined) {
      logText = opts.logText;
    } else {
      const path = opts.logPath ?? join(runsDir, 'selector', 'selector.log');
      const tail = await readLedgerTail(path, SELECTOR_RUN_TAIL_BYTES);
      if (tail.state !== 'read') return [];
      logText = tail.text;
      lowerBound = tail.truncated === true;
    }
    if (logText === null) return [];
    const fold = foldSelectorRunLog(logText);
    if (fold.events.length === 0) return [];

    const windowEvents = opts.windowEvents;
    const { cells, window } = selectorRunCells(fold, {
      ...(windowEvents === undefined ? {} : { windowEvents }),
      lowerBound,
    });
    const limit = Math.max(1, Math.min(opts.limit ?? SELECTOR_RUN_BACKLOG_MAX_ITEMS, SELECTOR_RUN_BACKLOG_ITEM_HARD_MAX));
    return cells.slice(0, limit).map((cell) => selectorRunItem(cell, window, repo));
  } catch {
    return [];
  }
}
