/**
 * restock.py dependency-gate park/unpark journal + jobs.jsonl dep outcomes
 * → self-improvement backlog items.
 *
 * Every restock pass (contrib/mac/restock.py, RQ-QUEUE-AUTOUNPARK-1) does
 * two things with dependency-gated work:
 *
 *  - dep_parks: a READY router-queue row whose `after=` deps are not all
 *    landed() — `dep in merged` (a jobs.jsonl outcome+MERGED row with
 *    launched !== false) or a router-queue DONE/MERGED/LANDED status — is
 *    rewritten as a PARKED-DEP[.lane] ready.tsv row whose prompt carries a
 *    `DEPENDENCY GATE:` id list, and one journal line is appended to the
 *    runs-root dispatch-events.log:
 *
 *      PARKED-DEP <job> deps=<csv ids>
 *
 *  - the auto-unpark pass: each tick restock re-reads every PARKED-DEP
 *    row's prompt gate ids and, when EVERY id sits in `merged`, rewrites
 *    the row back to READY and journals:
 *
 *      UNPARK <job> deps=<csv ids>
 *
 * A third UNPARK spelling covers the merge-rate recovery path for
 * PARKED-MERGERATE rows (a different park class this feed does not pair):
 *
 *      UNPARK <job> reason=MERGERATE observed_wait_seconds=<n>
 *
 * Until now the event stream had no reader. `phm fleet parked --json`
 * (runs-parked-queue.ts) is a point-in-time ready.tsv projection —
 * current PARKED-DEP rows with their unmet gate ids — autopilot.ts's
 * stale-parked-deps gap covers only the met-deps subset (every gate
 * merged but the row was never unparked), the dep-gate/queue readers
 * answer live questions, and restock's parked_diagnostics counters
 * (invalid/empty_gate/waiting/duplicate) print to stdout or --json and
 * are never journaled at all. Nothing folded the park/unpark history, so
 * recurring dependency stalls never became work.
 *
 * parkedDepBacklogItems carries both halves of the evidence into
 * discoverBacklog:
 *
 *  - 'dead-dep' cells, per gate id: a dep id recorded in the deps= list
 *    of recurring in-window PARKED-DEP events whose jobs.jsonl outcome
 *    history shows a terminal non-landed latest verdict — CLOSED or the
 *    canonical empty family (DONE-NOOP, EMPTY, EMPTY_DONE, SKIPPED-EMPTY,
 *    NOOP) — with no merged_jobs()-contract MERGED receipt and no later
 *    launch/batch_claim/claim-dedupe activity in the retained ledger.
 *    The auto-unpark pass releases a row only when every gate id reaches
 *    `merged`; a dep whose latest recorded outcome is terminal-empty or
 *    closed-unmerged can never satisfy that check, so every job parked
 *    behind it waits forever — the sharpest recurring stall the journal
 *    can prove. Deps with no outcome rows, an OPEN/PUBLISHED/latest
 *    in-flight verdict, a MERGED receipt anywhere in the tail, or a
 *    launch recorded after the dead verdict are unknown or alive and
 *    never join a cell.
 *  - 'churn' cells, per job: a job whose journal shows repeated
 *    PARKED-DEP → UNPARK(deps=) cycles — the dep set keeps flipping
 *    landed/unlanded (a gate dep reopened after merging, or a re-park
 *    racing the unpark pass) so the same row oscillates between parked
 *    and ready instead of converging.
 *  - 'unrecognized' drift cell: timestamped bodies under the PARKED-DEP
 *    or UNPARK verbs that match none of the writer's three pinned
 *    shapes — a grammar change or hand-edited journal stays visible
 *    instead of silently bypassing the fold.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. Both files are read once each through readLedgerTail's
 *    bounded no-follow tail; nothing is written and no network is
 *    touched. Missing, non-file or unreadable evidence yields no items
 *    for the affected cells — an unreadable jobs.jsonl simply means no
 *    dead-dep claims, never a guess.
 *  - The journal's local wall-time stamps carry no zone; they are read
 *    as UTC, the same convention the sibling dispatch-events.log folds
 *    apply. Rows outside [now - window, now + skew] contribute nothing.
 *  - jobs.jsonl coverage is bounded: merged_jobs() in restock reads the
 *    whole file while this fold sees only the retained tail, so a MERGED
 *    receipt older than the tail would be missed — dead-dep prompts say
 *    the claim covers the retained ledger tail and truncated tails are
 *    stated as lower bounds throughout.
 *  - Recurring means recorded. Cells emit only at the sibling feeds'
 *    bars — PARKED_DEP_MIN_ROWS recorded rows across
 *    PARKED_DEP_MIN_DAYS distinct UTC days inside the window (dead-dep
 *    additionally needs PARKED_DEP_MIN_JOBS distinct parked jobs behind
 *    the dep, churn needs PARKED_DEP_MIN_CYCLES completed cycles). One
 *    park, one cycle or one dead dep proves nothing.
 *  - Fleet machinery only: neither file carries a trustworthy per-row
 *    repository for this purpose and the journal describes this
 *    install's dispatch machinery, so items emit only when the backlog
 *    target's repository name is 'phantom' — the same last-segment rule
 *    the sibling fleet-evidence sources apply.
 *  - Dedup is downstream. Item ids hash the cell kind + repository +
 *    cell key (dep id or job id), never the counts or timestamps, so a
 *    refresh re-derives the same id.
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { ledgerEventName, ledgerJobId, ledgerPhase } from '../fleet/empty-cause.js';
import { isNodePoolLedgerRow, ledgerEventTs, ledgerOutcomeState } from '../fleet/jobs-ledger-dialect.js';
import { readLedgerTail, ROUTER_OUTCOME_LEDGER_LIMIT, ROUTER_OUTCOME_LEDGER_RELATIVE } from '../router/outcomes.js';
import { scrubSecrets } from '../util/scrub.js';

/** Items one call may emit; the cell set is bounded by distinct deps/jobs/drift. */
export const PARKED_DEP_MAX_ITEMS = 8;
const PARKED_DEP_ITEM_HARD_MAX = 25;
/** The window every fold anchors on: the fleet's recurring-evidence week. */
export const PARKED_DEP_WINDOW_HOURS = 168;
/**
 * Future-skew ceiling on journal stamps, the sibling feeds' one-minute
 * tolerance for same-host clock drift.
 */
export const PARKED_DEP_FUTURE_SKEW_MS = 60_000;
/** Recorded rows one cell needs inside the window… */
export const PARKED_DEP_MIN_ROWS = 3;
/** …spread across at least this many distinct UTC days. */
export const PARKED_DEP_MIN_DAYS = 2;
/** …and, for dead-dep cells, gating at least this many distinct parked jobs. */
export const PARKED_DEP_MIN_JOBS = 2;
/** Completed park→unpark cycles one job needs before its churn cell emits. */
export const PARKED_DEP_MIN_CYCLES = 3;
/**
 * Bounded tail for the runs-root dispatch-events.log. restock ev()s at
 * most a handful of PARKED-DEP/UNPARK lines per pass on a minutes
 * cadence, so 8 MiB (the sibling dispatch-events folds' bound) retains
 * far more than the 7-day window.
 */
export const PARKED_DEP_TAIL_BYTES = 8 * 1024 * 1024;
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** Journal-recorded text is unbounded; flatten, scrub and cap before use. */
const FIELD_MAX = 160;
/** Distinct recorded bodies quoted inside one unrecognized prompt before the remainder is summarized. */
const PROMPT_SAMPLES_MAX = 3;
/** Dep ids and parked job ids quoted inside one prompt before the remainder is summarized. */
const PROMPT_IDS_MAX = 5;
/** Distinct dep tokens tracked per churned job before the set stops growing. */
const MAX_CYCLE_DEPS = 16;
/** The journal's path inside the fleet runs dir (restock.py ev() appends it). */
export const PARKED_DEP_EVENTS_RELATIVE = 'dispatch-events.log';
/** The ledger tail bound — the shared router-outcome ledger limit. */
export const PARKED_DEP_LEDGER_TAIL_BYTES = ROUTER_OUTCOME_LEDGER_LIMIT;
/** The repository name the fleet machinery records: the last path segment, lowercased. */
const FLEET_REPO_NAME = 'phantom';
const fleetRepoName = (repo: string): string =>
  (repo.split('/').pop() ?? repo).trim().toLowerCase();

/** The writer's job-id shape (restock.py's parked-row fullmatch, first-char tightened). */
const JOB_TOKEN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
/** deps= tokens are comma-joined writer strings; each is validated before it can join an outcome. */
const DEP_TOKEN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;

/**
 * The terminal non-landed outcome vocabulary a dep's latest recorded
 * verdict may carry: CLOSED (closed-unmerged) plus the canonical empty
 * family outcomes.ts's TERMINAL_NOOP_PHASES pins — DONE-NOOP is the live
 * spelling dispatchd/restock write for already-merged, terminal-target,
 * recut-skip, repair-freshness and precheck-retirement verdicts. Any of
 * these means the dep produced no merge and, absent a later launch or
 * MERGED receipt, can never satisfy the unpark pass's `dep in merged`.
 */
const DEAD_OUTCOME_STATES: ReadonlySet<string> = new Set([
  'CLOSED', 'DONE-NOOP', 'EMPTY', 'EMPTY_DONE', 'SKIPPED-EMPTY', 'NOOP',
]);

/** Ledger events that prove a fresh attempt is in flight after a dead verdict. */
const LAUNCH_EVENTS: ReadonlySet<string> = new Set(['launch', 'batch_claim']);

// ---------------------------------------------------------------------------
// Journal parse — the writer's three pinned shapes
// ---------------------------------------------------------------------------

/** One validated park/unpark journal row. */
export interface ParkedDepRow {
  ms: number;
  utcDay: string;
  kind: 'park' | 'unpark-deps' | 'unpark-mergerate';
  job: string;
  /** deps= ids on park/unpark-deps rows (shape-valid tokens only); empty otherwise. */
  deps: string[];
  /** observed_wait_seconds on mergerate rows; null elsewhere. */
  waitSeconds: number | null;
}

/** A PARKED-DEP/UNPARK-prefixed body outside the pinned grammar, with its stamp. */
export interface UnrecognizedRow {
  ms: number;
  utcDay: string;
  body: string;
}

export interface ParkedDepJournal {
  rows: ParkedDepRow[];
  unrecognized: UnrecognizedRow[];
  malformedLines: number;
}

const LINE = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}) (.*)$/;
const PARKED_VERB = 'PARKED-DEP ';
const UNPARK_VERB = 'UNPARK ';
const PARKED_RE = /^PARKED-DEP ([A-Za-z0-9][A-Za-z0-9._-]{0,79}) deps=(.*)$/;
const UNPARK_DEPS_RE = /^UNPARK ([A-Za-z0-9][A-Za-z0-9._-]{0,79}) deps=(.*)$/;
const UNPARK_MERGERATE_RE = /^UNPARK ([A-Za-z0-9][A-Za-z0-9._-]{0,79}) reason=MERGERATE observed_wait_seconds=(\d+)$/;

/**
 * The log's local wall-time stamps carry no zone; reading them as UTC
 * keeps every row on one clock — the same convention
 * fleet-ctl-violation-backlog.ts and the other dispatch-events.log folds
 * apply to this journal.
 */
function eventMs(date: string, clock: string): number {
  if (!/^(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d$/.test(clock)) return NaN;
  const dayMs = Date.parse(`${date}T00:00:00Z`);
  if (!Number.isFinite(dayMs) || new Date(dayMs).toISOString().slice(0, 10) !== date) return NaN;
  return Date.parse(`${date}T${clock}Z`);
}

const utcDayOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

/** Journal-recorded text is unbounded; flatten, scrub and cap before use. */
function fieldText(value: string, max = FIELD_MAX): string {
  return scrubSecrets(value).replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, max);
}

/** deps= payload → validated dep tokens; malformed tokens drop out of matching but the row still parses. */
function parseDeps(payload: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of payload.split(',')) {
    const token = raw.trim();
    if (token === '' || seen.has(token)) continue;
    seen.add(token);
    if (DEP_TOKEN.test(token)) out.push(token);
  }
  return out;
}

/**
 * Pure: classify one journal line's post-timestamp remainder into a
 * validated row, an unrecognized drift body, or 'ignored' for unrelated
 * event kinds. deps= must carry at least one shape-valid token — an
 * empty or all-malformed list is writer drift, not a park the unpark
 * pass could ever read (its gate_ids() would return nothing and the row
 * would sit in parked_diagnostics' empty_gate forever).
 */
export function parseParkedDepLine(rest: string, ms: number): ParkedDepRow | UnrecognizedRow | 'ignored' {
  const utcDay = utcDayOf(ms);
  if (rest.startsWith(PARKED_VERB)) {
    const m = PARKED_RE.exec(rest);
    if (m === null) return { ms, utcDay, body: fieldText(rest) };
    const deps = parseDeps(m[2]!);
    if (deps.length === 0) return { ms, utcDay, body: fieldText(rest) };
    return { ms, utcDay, kind: 'park', job: m[1]!, deps, waitSeconds: null };
  }
  if (rest.startsWith(UNPARK_VERB)) {
    const mergerate = UNPARK_MERGERATE_RE.exec(rest);
    if (mergerate !== null) {
      const wait = Number.parseInt(mergerate[2]!, 10);
      return {
        ms, utcDay, kind: 'unpark-mergerate', job: mergerate[1]!, deps: [],
        waitSeconds: Number.isSafeInteger(wait) ? wait : null,
      };
    }
    const depsRow = UNPARK_DEPS_RE.exec(rest);
    if (depsRow !== null) {
      const deps = parseDeps(depsRow[2]!);
      if (deps.length === 0) return { ms, utcDay, body: fieldText(rest) };
      return { ms, utcDay, kind: 'unpark-deps', job: depsRow[1]!, deps, waitSeconds: null };
    }
    return { ms, utcDay, body: fieldText(rest) };
  }
  return 'ignored';
}

/**
 * Pure: parse journal text into validated rows, stamped unrecognized
 * bodies and the malformed tally. Lines outside the LINE shape that
 * still carry a timestamp count malformed (corrupt journal evidence);
 * unrelated non-timestamped text is ignored.
 */
export function parseParkedDepJournal(text: string): ParkedDepJournal {
  const out: ParkedDepJournal = { rows: [], unrecognized: [], malformedLines: 0 };
  for (const line of text.split('\n')) {
    const m = LINE.exec(line);
    if (m === null) {
      if (/^\d{4}-\d{2}-\d{2} /.test(line)) out.malformedLines += 1;
      continue;
    }
    const ms = eventMs(m[1]!, m[2]!);
    if (!Number.isFinite(ms)) {
      out.malformedLines += 1;
      continue;
    }
    const parsed = parseParkedDepLine(m[3]!, ms);
    if (parsed === 'ignored') continue;
    if ('kind' in parsed) out.rows.push(parsed);
    else out.unrecognized.push(parsed);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Journal fold — per-dep gate tallies, per-job cycles, drift
// ---------------------------------------------------------------------------

/** One dep id's gating track: the in-window PARKED-DEP events whose deps= lists name it. */
export interface DepGateTrack {
  rows: number;
  days: Set<string>;
  jobs: Set<string>;
  firstMs: number;
  lastMs: number;
}

/** One job's completed park→unpark cycle track. */
export interface CycleTrack {
  cycles: number;
  days: Set<string>;
  firstMs: number;
  lastMs: number;
  /** Union of dep ids seen across the job's in-window parks (bounded). */
  deps: Set<string>;
}

/** The unrecognized drift bucket. */
export interface UnrecognizedTrack {
  rows: number;
  days: Set<string>;
  firstMs: number;
  lastMs: number;
  samples: string[];
}

export interface ParkedDepFold {
  /** dep id → gating track over in-window park events. */
  depGates: Map<string, DepGateTrack>;
  /** job id → completed-cycle track. */
  cycles: Map<string, CycleTrack>;
  /** Jobs whose latest in-window event is an unreleased park — context tally. */
  unreleasedJobs: number;
  /** MERGERATE unparks recorded in-window — the other park class's releases, context only. */
  mergerateUnparks: number;
  /** In-window park/unpark-deps row totals — window context. */
  parks: number;
  depUnparks: number;
  unrecognized: UnrecognizedTrack;
  malformedLines: number;
}

const newDepGate = (): DepGateTrack => ({
  rows: 0, days: new Set(), jobs: new Set(),
  firstMs: Number.POSITIVE_INFINITY, lastMs: Number.NEGATIVE_INFINITY,
});

const newCycle = (): CycleTrack => ({
  cycles: 0, days: new Set(),
  firstMs: Number.POSITIVE_INFINITY, lastMs: Number.NEGATIVE_INFINITY,
  deps: new Set(),
});

const newUnrecognized = (): UnrecognizedTrack => ({
  rows: 0, days: new Set(), firstMs: Number.POSITIVE_INFINITY, lastMs: Number.NEGATIVE_INFINITY, samples: [],
});

/**
 * Pure: fold parsed journal rows into dep-gate tallies, per-job cycle
 * tracks and the drift bucket. Only rows inside [nowMs - windowHours,
 * nowMs + skew] count; file order is append order so per-job park/unpark
 * pairing walks the retained sequence directly — a park counts released
 * only when an UNPARK deps= row for the same job follows it before the
 * next park. Unreleased parks (latest event a park with no later
 * deps= unpark) are the designed waiting state — counted for prompt
 * context, never a cell.
 */
export function foldParkedDepRows(
  rows: readonly ParkedDepRow[],
  unrecognizedRows: readonly UnrecognizedRow[],
  nowMs: number,
  windowHours: number = PARKED_DEP_WINDOW_HOURS,
): ParkedDepFold {
  const since = nowMs - windowHours * 3_600_000;
  const until = nowMs + PARKED_DEP_FUTURE_SKEW_MS;
  const fold: ParkedDepFold = {
    depGates: new Map(),
    cycles: new Map(),
    unreleasedJobs: 0,
    mergerateUnparks: 0,
    parks: 0,
    depUnparks: 0,
    unrecognized: newUnrecognized(),
    malformedLines: 0,
  };
  // Per-job pending park awaiting its deps= unpark, in file order.
  const pending = new Map<string, { ms: number; day: string }>();
  // Dep ids seen per job across its in-window parks, for churn prompts.
  const jobDeps = new Map<string, Set<string>>();

  for (const row of rows) {
    if (row.ms < since || row.ms > until) continue;
    if (row.kind === 'unpark-mergerate') {
      fold.mergerateUnparks += 1;
      continue;
    }
    if (row.kind === 'park') {
      fold.parks += 1;
      pending.set(row.job, { ms: row.ms, day: row.utcDay });
      let deps = jobDeps.get(row.job);
      if (deps === undefined) {
        deps = new Set();
        jobDeps.set(row.job, deps);
      }
      for (const dep of row.deps) {
        if (deps.size < MAX_CYCLE_DEPS) deps.add(dep);
        const cycleTrack = fold.cycles.get(row.job);
        if (cycleTrack !== undefined && cycleTrack.deps.size < MAX_CYCLE_DEPS) cycleTrack.deps.add(dep);
        let track = fold.depGates.get(dep);
        if (track === undefined) {
          track = newDepGate();
          fold.depGates.set(dep, track);
        }
        track.rows += 1;
        track.days.add(row.utcDay);
        track.jobs.add(row.job);
        track.firstMs = Math.min(track.firstMs, row.ms);
        track.lastMs = Math.max(track.lastMs, row.ms);
      }
      continue;
    }
    // unpark-deps
    fold.depUnparks += 1;
    const wasPending = pending.get(row.job);
    if (wasPending === undefined) continue;
    pending.delete(row.job);
    let track = fold.cycles.get(row.job);
    if (track === undefined) {
      track = newCycle();
      fold.cycles.set(row.job, track);
      const seen = jobDeps.get(row.job);
      if (seen !== undefined) for (const dep of seen) if (track.deps.size < MAX_CYCLE_DEPS) track.deps.add(dep);
    }
    track.cycles += 1;
    track.days.add(wasPending.day);
    track.days.add(row.utcDay);
    track.firstMs = Math.min(track.firstMs, wasPending.ms);
    track.lastMs = Math.max(track.lastMs, row.ms);
  }
  // Jobs still pending at fold end: latest in-window event a park with no
  // later deps= unpark — unreleased as far as the retained journal proves.
  fold.unreleasedJobs = pending.size;

  for (const u of unrecognizedRows) {
    if (u.ms < since || u.ms > until) continue;
    const track = fold.unrecognized;
    track.rows += 1;
    track.days.add(u.utcDay);
    track.firstMs = Math.min(track.firstMs, u.ms);
    track.lastMs = Math.max(track.lastMs, u.ms);
    const text = fieldText(u.body);
    if (text !== '' && !track.samples.includes(text) && track.samples.length < 8) {
      track.samples.push(text);
    }
  }
  return fold;
}

// ---------------------------------------------------------------------------
// Ledger fold — per-job dep outcome state across the jobs.jsonl dialects
// ---------------------------------------------------------------------------

/** One job's dep-gate landability evidence inside the retained ledger tail. */
export interface DepOutcomeState {
  /** A merged_jobs()-contract MERGED receipt exists (event=outcome, state=MERGED, launched !== false). */
  mergedSeen: boolean;
  /** Latest outcome-resolved state across dialects ('MERGED', 'CLOSED', 'DONE-NOOP', 'OPEN', …), or null. */
  latestState: string | null;
  /** File-order index of the latest outcome row — ordering is append order, never wall clock. */
  latestOutcomeIdx: number;
  /** File-order index of the latest launch-ish activity row (-1 when none). */
  latestLaunchIdx: number;
  /** ISO stamp of the latest outcome row, for prompt context; null when absent. */
  latestOutcomeAt: string | null;
}

export interface DepOutcomeFold {
  states: Map<string, DepOutcomeState>;
  malformedLines: number;
}

const newDepOutcome = (): DepOutcomeState => ({
  mergedSeen: false,
  latestState: null,
  latestOutcomeIdx: -1,
  latestLaunchIdx: -1,
  latestOutcomeAt: null,
});

/**
 * The exact merged_jobs() contract restock's unpark pass applies
 * (launch_precheck.py): canonical event='outcome' + state='MERGED' rows
 * with launched !== false. Deliberately narrower than
 * ledgerOutcomeState — a MERGED verdict the producer's own set would
 * not count must not mark the dep landed here either.
 */
function isMergedReceipt(row: Record<string, unknown>): boolean {
  return row['event'] === 'outcome'
    && row['state'] === 'MERGED'
    && row['launched'] !== false
    && typeof row['job'] === 'string';
}

/** Launch-ish activity proving a fresh attempt after a dead verdict. */
function isLaunchActivity(row: Record<string, unknown>, event: string | null): boolean {
  if (event !== null && LAUNCH_EVENTS.has(event)) return true;
  // dispatchd's claim row carries launch_dedupe only when it really launches.
  return event === 'claim' && row['launch_dedupe'] === true;
}

const stampText = (ms: number | null): string | null =>
  ms === null ? null : new Date(ms).toISOString();

/**
 * Pure: fold jobs.jsonl text into per-job dep landability states. Rows
 * iterate in file (append) order — the latest outcome row wins by
 * position, not by timestamp, matching the ledger's own chronology.
 * Node-pool producer rows are skipped (different job-id dialect);
 * non-JSON lines count malformed. A job is 'dead' for gate purposes
 * when its latest outcome-resolved state sits in DEAD_OUTCOME_STATES,
 * no merged_jobs()-contract receipt exists anywhere in the tail, and no
 * launch-ish row follows that outcome.
 */
export function foldDepOutcomeRows(text: string): DepOutcomeFold {
  const fold: DepOutcomeFold = { states: new Map(), malformedLines: 0 };
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (line.trim() === '') continue;
    let row: Record<string, unknown>;
    try {
      const value: unknown = JSON.parse(line);
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        fold.malformedLines += 1;
        continue;
      }
      row = value as Record<string, unknown>;
    } catch {
      fold.malformedLines += 1;
      continue;
    }
    if (isNodePoolLedgerRow(row)) continue;
    const job = ledgerJobId(row);
    if (job === null || !JOB_TOKEN.test(job)) continue;
    let state = fold.states.get(job);
    if (state === undefined) {
      state = newDepOutcome();
      fold.states.set(job, state);
    }
    if (isMergedReceipt(row)) state.mergedSeen = true;
    const event = ledgerEventName(row);
    const phase = ledgerPhase(row);
    if (isLaunchActivity(row, event)) state.latestLaunchIdx = i;
    const outcome = ledgerOutcomeState(row, event, phase);
    if (outcome !== null) {
      state.latestOutcomeIdx = i;
      state.latestState = outcome;
      state.latestOutcomeAt = stampText(ledgerEventTs(row, phase));
    }
  }
  return fold;
}

/** True when the dep's retained-ledger evidence proves it can never satisfy the unpark gate. */
export function depOutcomeIsDead(state: DepOutcomeState | undefined): boolean {
  if (state === undefined) return false;
  if (state.mergedSeen) return false;
  if (state.latestState === null || !DEAD_OUTCOME_STATES.has(state.latestState)) return false;
  // A launch recorded after the dead verdict means a fresh attempt is in
  // flight — the dep is alive, not dead.
  return state.latestLaunchIdx < state.latestOutcomeIdx;
}

// ---------------------------------------------------------------------------
// Item composition
// ---------------------------------------------------------------------------

type CellKind = 'dead-dep' | 'churn' | 'unrecognized';

function itemId(kind: CellKind, repo: string, key: string | null): string {
  const cell = key === null ? kind : `${kind}:${key}`;
  const hash = createHash('sha256').update(`parked-dep:${cell}:${repo.toLowerCase()}`).digest('hex').slice(0, 16);
  return `parked-dep-${kind}-${hash}`;
}

function makeItem(kind: CellKind, repo: string, key: string | null, title: string, prompt: string): CloudBacklogItem {
  return {
    id: itemId(kind, repo, key),
    title: title.slice(0, MAX_TITLE_CHARS),
    prompt,
    area: 'parked-dep',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

const truncationNote = (truncated: boolean): string =>
  truncated ? ' The journal tail was truncated, so these counts cover only the retained bytes — treat every tally as a lower bound.' : '';

const ledgerNote = (ledgerReadable: boolean, ledgerTruncated: boolean): string =>
  !ledgerReadable
    ? ' The jobs.jsonl ledger was unreadable, so no dep outcome claims are made this refresh.'
    : ledgerTruncated
      ? ' The jobs.jsonl tail was also truncated, so a MERGED receipt older than the retained bytes would not be seen — the dead verdict covers the retained ledger tail only.'
      : '';

const NO_CHANGE = 'If the window has rolled forward, the dep has since merged or been relaunched, the parked rows were unparked or retired by hand, or the cause is owner-only — report no-change and name the evidence.';

const EVIDENCE = 'The evidence is dispatch-events.log at the root of the fleet runs directory (~/.ashlr-runs or $ASHLR_RUNS_DIR) — the runs-ROOT append-only journal contrib/mac/restock.py\'s ev() writes each pass — paired with metrics/jobs.jsonl under the same runs dir, the outcome ledger restock\'s unpark pass reads. Until now the PARKED-DEP/UNPARK event stream had no backlog reader: `phm fleet parked --json` is a point-in-time ready.tsv projection, autopilot\'s stale-parked-deps gap covers only gates that already merged, dep-gate and queue readers answer live questions, and restock\'s parked_diagnostics counters print to stdout without being journaled.';

const depGateContract = 'The auto-unpark pass (RQ-QUEUE-AUTOUNPARK-1) releases a PARKED-DEP row only when EVERY id in its prompt\'s DEPENDENCY GATE list has a jobs.jsonl outcome+MERGED receipt with launched !== false — the merged_jobs() contract in contrib/mac/launch_precheck.py. A dep whose latest recorded outcome is CLOSED or the canonical empty family (DONE-NOOP and kin) and which has no MERGED receipt and no later launch in the retained ledger can never satisfy that check.';

function idsText(ids: Iterable<string>): string {
  const all = [...ids].sort();
  const shown = all.slice(0, PROMPT_IDS_MAX).join(', ');
  return all.length > PROMPT_IDS_MAX ? `${shown}, and ${all.length - PROMPT_IDS_MAX} more` : shown;
}

function deadDepPrompt(
  dep: string,
  track: DepGateTrack,
  state: DepOutcomeState,
  repo: string,
  journalTruncated: boolean,
  ledgerReadable: boolean,
  ledgerTruncated: boolean,
): string {
  return [
    `Dependency gate ${dep} on ${repo} finished without landing, yet ${track.jobs.size} distinct parked job(s) keep waiting on it — the auto-unpark pass can never release them.`,
    '',
    `Inside the ${PARKED_DEP_WINDOW_HOURS}-hour journal window the ledger recorded ${track.rows} PARKED-DEP event(s) gating on ${dep} across ${track.days.size} distinct UTC day(s), behind ${track.jobs.size} distinct job(s) (${idsText(track.jobs)}). The dep's retained jobs.jsonl evidence resolves its latest outcome to '${state.latestState}'${state.latestOutcomeAt !== null ? ` at ${state.latestOutcomeAt}` : ''} with no merged_jobs()-contract MERGED receipt and no later launch activity.`,
    '',
    EVIDENCE,
    '',
    depGateContract,
    '',
    `Each parked job's prompt carries ${dep} in its DEPENDENCY GATE list; restock's unpark pass skips the row while any gate id is absent from merged, and this dep's terminal verdict means it never arrives — the rows sit PARKED-DEP indefinitely. Find the dep's real state: read its jobs.jsonl rows and router-queue line (\`phm fleet parked --json\` lists the live unmet gates), then either revive the dep's work, retarget or close the parked dependents' gate lists, or enqueue the dep's successor under a fresh id and update the gates. If the dep has since merged or the rows were unparked — report no-change and name the evidence. ${NO_CHANGE}${truncationNote(journalTruncated)}${ledgerNote(ledgerReadable, ledgerTruncated)}`,
  ].join('\n');
}

function churnPrompt(
  job: string,
  track: CycleTrack,
  context: { unreleased: number; mergerate: number; parks: number; unparks: number },
  repo: string,
  journalTruncated: boolean,
): string {
  return [
    `Job ${job} on ${repo} keeps cycling through dependency parks — ${track.cycles} completed PARKED-DEP → UNPARK rounds inside the window instead of converging.`,
    '',
    `Inside the ${PARKED_DEP_WINDOW_HOURS}-hour journal window the ledger recorded ${track.cycles} completed park→unpark cycle(s) for ${job} across ${track.days.size} distinct UTC day(s) (window totals: ${context.parks} parks, ${context.unparks} dep unparks, ${context.unreleased} jobs still parked, ${context.mergerate} mergerate unparks). Gate ids seen across its parks: ${track.deps.size === 0 ? 'none recorded' : idsText(track.deps)}.`,
    '',
    EVIDENCE,
    '',
    `Each cycle means restock parked the row behind unmet after= deps, the auto-unpark pass later found every gate id merged and restored it to READY, and a subsequent pass parked it again — the dep set keeps flipping landed/unlanded (a gate dep reopened after merging, a recut superseding the merge receipt, or the parked row's prompt gate diverging from its after= attrs). Find which dep flaps: compare the job's gate ids against jobs.jsonl outcome history and the router-queue line's current status; if a dep oscillates MERGED→reopened, stabilize the dep or pin the dependents' gates to a settled id. If the job has since stayed READY or parked steadily — report no-change and name the evidence. ${NO_CHANGE}${truncationNote(journalTruncated)}`,
  ].join('\n');
}

function unrecognizedPrompt(track: UnrecognizedTrack, repo: string, journalTruncated: boolean): string {
  const samples = track.samples.slice(0, PROMPT_SAMPLES_MAX).map((s) => `'${s}'`).join(', ');
  return [
    `restock.py's dependency-gate journal family on ${repo} keeps recording PARKED-DEP/UNPARK bodies outside the writer's pinned grammar — ${track.rows} unrecognized row(s) across ${track.days.size} distinct UTC day(s).`,
    '',
    `Sample bodies: ${samples === '' ? '(none recorded)' : samples}.`,
    '',
    EVIDENCE,
    '',
    `The pinned writer emits exactly three shapes — 'PARKED-DEP <job> deps=<csv>', 'UNPARK <job> deps=<csv>' and 'UNPARK <job> reason=MERGERATE observed_wait_seconds=<n>' — so recurring bodies outside them mean either restock.py gained a new park/unpark spelling this feed does not know, or the journal rows drifted from the writer's contract. Find which: diff the live restock.py ev() call sites against the pinned shapes and inspect the journal rows; if the grammar is unchanged and the rows are malformed — report no-change and name the evidence. ${NO_CHANGE}${truncationNote(journalTruncated)}`,
  ].join('\n');
}

export interface ParkedDepItemsOptions {
  /** Backlog target in owner/name form; the journals describe the fleet repo only. */
  repo: string;
  /** Journal override (default: <runsDir>/dispatch-events.log). */
  journalPath?: string;
  /** Outcome-ledger override (default: <runsDir>/metrics/jobs.jsonl). */
  ledgerPath?: string;
  /** Runs dir for the defaults; $ASHLR_RUNS_DIR wins when set. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Most items one call emits (default PARKED_DEP_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Clock anchoring the window (default: now). */
  now?: Date;
}

/**
 * Backlog items for the dependency-gate park/unpark journal's recurring
 * dead-dep stalls, park/unpark churn and unrecognized drift. Total: any
 * read or fold failure yields no items rather than throwing into
 * discovery.
 */
export async function parkedDepBacklogItems(opts: ParkedDepItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    if (!CLOUD_REPO_PATTERN.test(repo)) return [];
    const nowMs = (opts.now ?? new Date()).getTime();
    const home = opts.homeDir ?? homedir();
    const runsDir = opts.runsDir ?? process.env['ASHLR_RUNS_DIR'] ?? join(home, '.ashlr-runs');
    const journalPath = opts.journalPath ?? join(runsDir, PARKED_DEP_EVENTS_RELATIVE);
    const ledgerPath = opts.ledgerPath ?? join(runsDir, ROUTER_OUTCOME_LEDGER_RELATIVE);

    const [journalTail, ledgerTail] = await Promise.all([
      readLedgerTail(journalPath, PARKED_DEP_TAIL_BYTES),
      readLedgerTail(ledgerPath, PARKED_DEP_LEDGER_TAIL_BYTES),
    ]);
    if (journalTail.state !== 'read') return [];

    const parsed = parseParkedDepJournal(journalTail.text);
    const fold = foldParkedDepRows(parsed.rows, parsed.unrecognized, nowMs);
    fold.malformedLines = parsed.malformedLines;

    // Ledger side: dep outcome states. An unreadable ledger means no
    // dead-dep claims — journal-side cells still emit on their own.
    const ledgerReadable = ledgerTail.state === 'read';
    const depStates = new Map<string, DepOutcomeState>();
    if (ledgerReadable) {
      for (const [job, state] of foldDepOutcomeRows(ledgerTail.text).states) {
        depStates.set(job, state);
      }
    }

    const meetsBar = (rows: number, days: number): boolean =>
      rows >= PARKED_DEP_MIN_ROWS && days >= PARKED_DEP_MIN_DAYS;

    const candidates: CloudBacklogItem[] = [];
    const context = {
      unreleased: fold.unreleasedJobs,
      mergerate: fold.mergerateUnparks,
      parks: fold.parks,
      unparks: fold.depUnparks,
    };

    // dead-dep cells: dep gate tracks meeting the bars whose dep is dead.
    const deadDeps: Array<{ dep: string; track: DepGateTrack; state: DepOutcomeState }> = [];
    for (const [dep, track] of fold.depGates) {
      if (!meetsBar(track.rows, track.days.size)) continue;
      if (track.jobs.size < PARKED_DEP_MIN_JOBS) continue;
      const state = depStates.get(dep);
      if (!depOutcomeIsDead(state)) continue;
      deadDeps.push({ dep, track, state: state! });
    }
    deadDeps.sort((a, b) => b.track.rows - a.track.rows || a.dep.localeCompare(b.dep));
    for (const { dep, track, state } of deadDeps) {
      candidates.push(makeItem(
        'dead-dep',
        repo,
        dep,
        `Dep gate ${dep} finished without landing; parked jobs wait forever`,
        deadDepPrompt(dep, track, state, repo, journalTail.truncated, ledgerReadable, ledgerReadable ? ledgerTail.truncated : false),
      ));
    }

    // churn cells.
    const churns: Array<{ job: string; track: CycleTrack }> = [];
    for (const [job, track] of fold.cycles) {
      if (track.cycles < PARKED_DEP_MIN_CYCLES) continue;
      if (track.days.size < PARKED_DEP_MIN_DAYS) continue;
      churns.push({ job, track });
    }
    churns.sort((a, b) => b.track.cycles - a.track.cycles || a.job.localeCompare(b.job));
    for (const { job, track } of churns) {
      candidates.push(makeItem(
        'churn',
        repo,
        job,
        `Job ${job} keeps cycling through dependency parks`,
        churnPrompt(job, track, context, repo, journalTail.truncated),
      ));
    }

    // unrecognized drift cell.
    if (meetsBar(fold.unrecognized.rows, fold.unrecognized.days.size)) {
      candidates.push(makeItem(
        'unrecognized',
        repo,
        null,
        `Dependency-gate journal keeps recording unrecognized park/unpark bodies`,
        unrecognizedPrompt(fold.unrecognized, repo, journalTail.truncated),
      ));
    }

    const limit = Math.max(1, Math.min(opts.limit ?? PARKED_DEP_MAX_ITEMS, PARKED_DEP_ITEM_HARD_MAX));
    return candidates.slice(0, limit);
  } catch {
    return [];
  }
}
