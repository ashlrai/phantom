/**
 * Empty-stop apply-stage commit health → self-improvement backlog items.
 *
 * `phm jobs empty --by-family --apply` and the self-tick's empty-stop
 * stage (runEmptyStopStage inside the planner-tick step,
 * src/cli/fleet-self-tick.ts → runEmptyApplyTick in
 * src/core/fleet/empty-family-apply.ts) retire READY jobs of
 * empty-heavy families: 'stop' families' exact ids go to queue/RETIRED,
 * 'reroute' families' lane hints to queue/lane-avoid.tsv, and every
 * committed apply stamps queue/empty-family-actions.json
 * (jobs.empty.actions.v1) with last_run_ms plus the entries still
 * nominally in force. The stage runs at most once an hour inside every
 * self-tick and NEVER fails the tick: its ran/reason result is merged
 * into the planner-tick step's --json output but is not journaled —
 * queue/self-tick.jsonl records only failedSteps, hooks and
 * familyStops. applyEmptyFamilies itself returns before commit
 * (known:false, nothing written) whenever the by-family report, a queue
 * file or the action record cannot be read, and runEmptyApplyTick
 * skips 'action record unknown' forever once the state file fails
 * parseState's contract — so a stage that stopped committing looks
 * exactly like a healthy quiet fleet: no failed step, no journal row,
 * no report anyone is prompted to run.
 *
 * Until now the state file's last_run_ms had no reader at all —
 * `phm jobs empty --by-family --undo <family>` is its only consumer —
 * so the brake's own health was unverifiable. emptyStopBacklogItems
 * carries the same files into discoverBacklog: the action record is
 * read once through readSource's bounded no-follow whole-file read and
 * the self-tick journal through readLedgerTail's bounded tail, and the
 * stage's apply-mode records are the corroboration that separates "the
 * stage should be committing" from "the fleet is deliberately parked"
 * (a dry-run schedule, the empty_stop.off kill switch, a custom runs
 * dir, or a host that simply is not ticking).
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. Both files are read bounded and no-follow; the kill
 *    switch is read through the writer's own readEmptyStopOff. A
 *    missing action record is NOT automatically a finding — a fresh
 *    install that has not applied yet is clean — it becomes evidence
 *    only when apply-mode self-tick records prove the stage has been
 *    attempting for over an hour without ever committing.
 *  - 'apply' mode is the only counted tick mode: dry-run self-ticks
 *    cannot commit by design, so they never count as missed
 *    opportunities. A missing, unreadable or non-file self-tick journal
 *    yields no items — the stage's health is then unverifiable, never
 *    guessed.
 *  - The kill switch suppresses every cell: empty_stop.off = 1 parks
 *    the stage deliberately, and a degraded config read leaves the
 *    evidence standing with the uncertainty named in the prompt.
 *  - Recurring means repeated, not single: every kind first requires at
 *    least one apply-mode record inside EMPTY_STOP_RECENT_MS — proof the
 *    stage is being asked to run now — and the corrupt/missing cells
 *    need EMPTY_STOP_MIN_APPLY_TICKS of them, while the stall cell needs
 *    the recorded last_run_ms older than EMPTY_APPLY_STALL_MS (three
 *    times the stage's own hourly gate — a healthy commit is never older
 *    than about two tick intervals) AND at least
 *    EMPTY_STOP_MIN_MISSED_COMMITS apply-mode records stamped at or
 *    after last_run_ms + the hourly gate, each a tick that should have
 *    committed and did not.
 *  - The evidence carries no repository dimension — it describes this
 *    install's fleet machinery. Items therefore emit only when the
 *    backlog target's repository name is 'phantom', the same
 *    last-segment rule the sibling fleet-evidence sources apply.
 *  - Dedup is downstream. Item ids key on the cell kind — never counts
 *    or timestamps — so a refresh re-derives the same ids and
 *    appendUserBacklogItems adds only what is new; a stage that
 *    resumes committing simply stops re-adding.
 *  - Every recorded string is untrusted text: entry reasons are
 *    scrubbed, flattened and capped before they reach a prompt.
 */
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { readEmptyStopOff } from '../fleet/empty-family-apply.js';
import { readSource } from '../fleet/runs-parked-queue.js';
import { SELF_TICK_HISTORY } from '../fleet/self-tick-last.js';
import { readLedgerTail } from '../router/outcomes.js';
import { parseSelfTickJournal } from './self-tick-backlog.js';

/** Items one call may emit; the fold produces at most one cell per kind. */
export const EMPTY_STOP_BACKLOG_MAX_ITEMS = 4;
const EMPTY_STOP_ITEM_HARD_MAX = 10;
/**
 * Whole-file bound for the action record. Entries carry stop ids arrays;
 * the observed live file is ~14 KiB, so 1 MiB is generous — beyond it the
 * read reports 'degraded' and the source stays quiet rather than parse a
 * clipped JSON document.
 */
export const EMPTY_STOP_STATE_MAX_BYTES = 1024 * 1024;
/** Bounded tail for the self-tick journal; same bound the sibling fold applies. */
const EMPTY_STOP_TICK_TAIL_BYTES = 512 * 1024;
/**
 * The stage's own commit cadence: runEmptyApplyTick applies at most once
 * an hour (HOUR_MS in empty-family-apply.ts, duplicated here because the
 * writer keeps it private). A healthy last_run_ms is never older than
 * about one gate plus one self-tick interval (≤ 3600s), so ~2h; the stall
 * bar sits at 3h to stay clear of schedule jitter.
 */
export const EMPTY_APPLY_GATE_MS = 3_600_000;
export const EMPTY_APPLY_STALL_MS = 3 * EMPTY_APPLY_GATE_MS;
/** Evidence window for apply-mode self-tick records: one day, the sibling convention. */
export const EMPTY_STOP_LOOKBACK_MS = 24 * 3_600_000;
/**
 * Recency bar for the corrupt/missing cells: apply-mode records inside
 * this window prove the stage is being asked to run now, not just once
 * long ago. Six hours covers the stall bar plus margin.
 */
export const EMPTY_STOP_RECENT_MS = 6 * 3_600_000;
/** Apply-mode records a corrupt or missing state needs before it counts as repeated failure. */
export const EMPTY_STOP_MIN_APPLY_TICKS = 2;
/** Missed-commit records a stalled last_run_ms needs before it counts as repeated failure. */
export const EMPTY_STOP_MIN_MISSED_COMMITS = 2;
/** Future-skew allowance on record and entry timestamps, same convention the sibling folds tolerate. */
const EMPTY_STOP_FUTURE_SKEW_MS = 60_000;
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** The fleet's own repository label: apply-stage evidence is this install's machinery, never another target's. */
const FLEET_REPO_NAME = 'phantom';
/** The writer's action-record schema stamp (jobs.empty.actions.v1). */
const STATE_SCHEMA = 'jobs.empty.actions.v1';
/** The writer's id shape for retired job ids inside entries (SAFE_ID in empty-family-apply.ts). */
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

type CellKind = 'apply-stalled' | 'state-corrupt' | 'state-missing';

export interface EmptyStopItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Runs dir holding queue/; $ASHLR_RUNS_DIR wins when set, else ~/.ashlr-runs. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Most items one call emits (default EMPTY_STOP_BACKLOG_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Clock anchoring the windows (default: now). */
  now?: Date;
  /** Kill-switch seam (default readEmptyStopOff); tests inject a canned answer. */
  readOff?: (runsDir: string) => Promise<boolean | null>;
}

/** One action-record entry that passed the writer's contract (ids validated, not retained). */
export interface EmptyStopEntry {
  family: string;
  lane: string;
  action: 'stop' | 'reroute';
  /** Hint expiry, unix epoch seconds — same unit the writer records. */
  until: number;
  reason: string;
}

/** The parsed action record: last commit stamp, contract-valid entries and the drop count. */
export interface EmptyStopState {
  /** Last committed apply, epoch ms; null when the record never stamped one (manual applies do not). */
  lastRunMs: number | null;
  entries: EmptyStopEntry[];
  /** Entries dropped for failing the writer's per-entry contract. */
  invalidEntries: number;
}

/** One evidence cell: a kind plus the recorded detail its prompt quotes. */
export interface EmptyStopCell {
  kind: CellKind;
  /** Apply-mode self-tick records counted as evidence. */
  applyTicks: number;
  /** For apply-stalled: apply-mode records stamped at/after the hourly gate past last_run_ms. */
  missedCommits: number;
  /** For apply-stalled: epoch ms of the last recorded commit; null for the other kinds. */
  lastRunMs: number | null;
  /** Entries still nominally in force (until > now) at read time. */
  liveEntries: number;
  /** Entries past their until still on file — no apply has cleaned them. */
  expiredEntries: number;
  invalidEntries: number;
  /** True when the self-tick journal tail was truncated: tick counts are lower bounds. */
  lowerBound: boolean;
}

/** The repository name the fleet machinery records: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * Pure: validate the action record against the writer's parseState
 * contract — schema 'jobs.empty.actions.v1', an entries array, and
 * per-entry {family, lane, action stop|reroute, ids of SAFE_ID strings,
 * finite until, string reason}. Anything else is not this contract's
 * evidence: invalid JSON, a foreign schema or a non-array entries field
 * returns null (the writer itself would skip 'action record unknown'),
 * while entries that fail their own contract are dropped and counted.
 */
export function parseEmptyStopState(text: string): EmptyStopState | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(value)) return null;
  if (value['schema'] !== STATE_SCHEMA) return null;
  const rawEntries = value['entries'];
  if (!Array.isArray(rawEntries)) return null;
  const lastRun = value['last_run_ms'];
  const entries: EmptyStopEntry[] = [];
  let invalidEntries = 0;
  for (const entry of rawEntries) {
    if (!isRecord(entry)) { invalidEntries += 1; continue; }
    const family = entry['family'];
    const lane = entry['lane'];
    const action = entry['action'];
    const ids = entry['ids'];
    const until = entry['until'];
    const reason = entry['reason'];
    if (typeof family !== 'string' || family === '') { invalidEntries += 1; continue; }
    if (typeof lane !== 'string' || lane === '') { invalidEntries += 1; continue; }
    if (action !== 'stop' && action !== 'reroute') { invalidEntries += 1; continue; }
    if (!Array.isArray(ids) || !ids.every((id) => typeof id === 'string' && SAFE_ID.test(id))) { invalidEntries += 1; continue; }
    if (typeof until !== 'number' || !Number.isFinite(until)) { invalidEntries += 1; continue; }
    if (typeof reason !== 'string') { invalidEntries += 1; continue; }
    entries.push({ family, lane, action, until, reason });
  }
  return {
    lastRunMs: typeof lastRun === 'number' && Number.isFinite(lastRun) ? lastRun : null,
    entries,
    invalidEntries,
  };
}

/** The minimal tick shape the fold needs from a validated self-tick record. */
export interface EmptyStopTick {
  atMs: number;
  mode: string;
}

/**
 * Pure: fold the parsed action record and the self-tick journal's
 * apply-mode records into at most one cell per kind. `state` is 'missing'
 * (no file), 'corrupt' (read fine, fails the writer's contract) or the
 * parsed record; `applyTicks` is every journal record inside the
 * lookback window — the caller filters to mode 'apply'. Every kind
 * first requires the stage to be attempting NOW: at least one
 * apply-mode record inside EMPTY_STOP_RECENT_MS, so a fleet whose
 * self-tick stopped hours ago never queues work for a stage that is
 * not even being asked to run.
 */
export function foldEmptyStopCells(input: {
  state: EmptyStopState | 'missing' | 'corrupt';
  applyTicks: readonly EmptyStopTick[];
  nowMs: number;
  journalTruncated?: boolean;
}): EmptyStopCell[] {
  const { state, applyTicks, nowMs } = input;
  const lowerBound = input.journalTruncated === true;
  const recent = applyTicks.filter((t) => t.atMs >= nowMs - EMPTY_STOP_RECENT_MS);
  if (recent.length === 0) return [];
  const cells: EmptyStopCell[] = [];
  const base = { applyTicks: recent.length, missedCommits: 0, lastRunMs: null, liveEntries: 0, expiredEntries: 0, invalidEntries: 0, lowerBound };

  if (state === 'missing' || state === 'corrupt') {
    // No hourly gate can engage in either state — a missing record parses
    // as fresh (last_run_ms null) and a corrupt one skips before the gate —
    // so every apply-mode tick is a failed commit attempt. Repeated recent
    // attempts with the file still absent/corrupt is the wedge.
    if (recent.length >= EMPTY_STOP_MIN_APPLY_TICKS) {
      cells.push({ ...base, kind: state === 'missing' ? 'state-missing' : 'state-corrupt' });
    }
    return cells;
  }

  if (state.lastRunMs === null) return cells;
  if (nowMs - state.lastRunMs <= EMPTY_APPLY_STALL_MS) return cells;
  // A missed commit is an apply-mode record stamped at or after the hourly
  // gate past the last commit — a tick that should have written the file.
  const missedCommits = applyTicks.filter((t) => t.atMs >= state.lastRunMs! + EMPTY_APPLY_GATE_MS).length;
  if (missedCommits < EMPTY_STOP_MIN_MISSED_COMMITS) return cells;
  const nowS = nowMs / 1000;
  cells.push({
    ...base,
    applyTicks: applyTicks.length,
    kind: 'apply-stalled',
    missedCommits,
    lastRunMs: state.lastRunMs,
    liveEntries: state.entries.filter((e) => e.until > nowS).length,
    expiredEntries: state.entries.filter((e) => e.until <= nowS).length,
    invalidEntries: state.invalidEntries,
  });
  return cells;
}

const EVIDENCE = 'The evidence is queue/empty-family-actions.json under the fleet runs directory (~/.ashlr-runs or $ASHLR_RUNS_DIR), schema jobs.empty.actions.v1 — the action record applyEmptyFamilies (src/core/fleet/empty-family-apply.ts) commits on every applied run: last_run_ms stamps the last commit and entries carry the stop/reroute decisions still nominally in force until their expiry. The empty-stop stage runs inside the planner-tick step of every `ashlr fleet self-tick` (src/cli/fleet-self-tick.ts runEmptyStopStage → runEmptyApplyTick), at most once an hour, and never fails the tick — its ran/reason result lands in the planner-tick step\'s --json output but is not journaled: queue/self-tick.jsonl records only failedSteps, hooks and familyStops. applyEmptyFamilies returns before commit (known:false, nothing written) whenever the by-family report, a queue file or the action record cannot be read, and runEmptyApplyTick skips \'action record unknown\' forever once the state file fails parseState\'s contract — so a stage that stopped committing looks exactly like a healthy quiet fleet. Until this feed the file\'s last_run_ms had no reader at all — `phm jobs empty --by-family --undo <family>` is its only consumer.';

const NO_CHANGE = 'If the stage resumed committing, the fleet was deliberately parked — fleet config empty_stop.off is 1, the schedule runs self-tick without --apply, or the runs dir is a custom one the stage refuses (custom-runs-dir-no-empty-stop) — or the self-tick itself stopped running apply-mode ticks, report no-change and name the evidence.';

function isoOrUnknown(ms: number | null): string {
  return ms === null ? 'never recorded' : new Date(ms).toISOString();
}

function entriesText(cell: EmptyStopCell): string {
  const parts: string[] = [];
  if (cell.liveEntries > 0) parts.push(`${cell.liveEntries} ${cell.liveEntries === 1 ? 'entry is' : 'entries are'} still nominally in force`);
  if (cell.expiredEntries > 0) parts.push(`${cell.expiredEntries} expired ${cell.expiredEntries === 1 ? 'entry is' : 'entries are'} still on file awaiting an apply that never cleaned them`);
  if (cell.invalidEntries > 0) parts.push(`${cell.invalidEntries} recorded ${cell.invalidEntries === 1 ? 'entry failed' : 'entries failed'} the writer's per-entry contract and ${cell.invalidEntries === 1 ? 'was' : 'were'} dropped`);
  return parts.length === 0 ? 'The record carries no entries.' : parts.join('; ') + '.';
}

function boundText(cell: EmptyStopCell): string {
  return cell.lowerBound ? ' The self-tick journal tail was truncated, so the tick counts are a lower bound.' : '';
}

function stallPrompt(cell: EmptyStopCell): string {
  return [
    `Phantom's empty-stop apply has not committed since ${isoOrUnknown(cell.lastRunMs)} — ${cell.missedCommits} apply-mode self-tick records ran at or past its hourly gate without writing queue/empty-family-actions.json, the self-improvement work this backlog exists for.`,
    '',
    `Every apply-mode record stamped at or after last_run_ms + one hour is a tick that should have committed and did not: during a stall the hourly gate never re-engages (the recorded last_run_ms keeps ageing), so applyEmptyFamilies runs on every tick and returns before commit whenever the by-family report, a queue file or the action record cannot be read — known:false, nothing written, no failed step. ${cell.missedCommits} such records inside the window.${entriesText(cell)}${boundText(cell)}`,
    '',
    EVIDENCE,
    '',
    `Find which pre-commit read is failing: the by-family report's source is metrics/jobs.jsonl (readEmptyFamilies returns null on an unreadable ledger → known:false every tick), the queue files are queue/router-queue.md, queue/RETIRED and queue/lane-avoid.tsv under the same runs dir, and the action record itself is queue/empty-family-actions.json — a file that parses but whose entries the writer rejects still commits, while one that fails parseState wholesale lands in the sibling state-corrupt cell instead. Check \`phm fleet config get empty_stop.off\` first — a deliberate park is the expected cause — then whether the installed schedule runs self-tick --apply at all. While the stage is stalled the brake writes no stop decisions: empty-heavy families' READY jobs keep launching and finishing empty. If the evidence resolves to the kill switch, a dry-run schedule, pinned ops machinery or an honestly empty report — report no-change and name it. ${NO_CHANGE}`,
  ].join('\n');
}

function corruptPrompt(cell: EmptyStopCell): string {
  return [
    `queue/empty-family-actions.json fails the empty-stop writer's own contract — ${cell.applyTicks} apply-mode self-tick records inside the recent window skipped 'action record unknown' while the file stayed unparseable.`,
    '',
    `runEmptyApplyTick parses the action record before its hourly gate: parseState returns null on invalid JSON, a schema other than jobs.empty.actions.v1, or a non-array entries field, and the stage then skips 'action record unknown' on EVERY apply tick — no commit is ever attempted, last_run_ms is frozen inside the corrupt file, and no writer path rewrites it. Manual \`phm jobs empty --by-family --apply\` refuses the same file the same way (applyEmptyFamilies returns known:false before commit). The wedge persists until someone removes or replaces the file.${boundText(cell)}`,
    '',
    EVIDENCE,
    '',
    `Inspect the file itself: a schema drift from a newer or older writer, a hand edit, or a truncated write are the usual causes — compare what is actually there against the parseState contract in src/core/fleet/empty-family-apply.ts. If the writer's contract is too strict for a legitimate newer schema this repository now emits, the fix is the parser; if the file is ops-side damage under ~/.ashlr-runs, repairing or removing it is a trusted-terminal action — report no-change and name the evidence either way. ${NO_CHANGE}`,
  ].join('\n');
}

function missingPrompt(cell: EmptyStopCell): string {
  return [
    `Self-tick apply-mode records show the empty-stop stage repeatedly attempting but queue/empty-family-actions.json was never created — every apply attempt fails before its commit.`,
    '',
    `A missing action record parses as a fresh empty state, so the hourly gate can never engage and applyEmptyFamilies runs on EVERY apply-mode tick; it commits unconditionally — creating the file — once the by-family report, the queue files and the state read cleanly. ${cell.applyTicks} apply-mode records inside the recent window therefore mean every one of those attempts returned known:false before commit: the by-family report unreadable (metrics/jobs.jsonl), a queue file unreadable, or the stage deliberately parked.${boundText(cell)}`,
    '',
    EVIDENCE,
    '',
    `Find which pre-commit read fails every tick: check metrics/jobs.jsonl is readable and still a regular file the ledger readers accept (readEmptyFamilies → null is the known:false path), that queue/router-queue.md, queue/RETIRED and queue/lane-avoid.tsv under the runs dir are readable, and \`phm fleet config get empty_stop.off\` for a deliberate park. A brand-new install whose first apply has not landed yet is the honest alternative — the cell only fires on repeated recent apply-mode records, so check the schedule's mode and uptime before changing anything. ${NO_CHANGE}`,
  ].join('\n');
}

function cellPrompt(cell: EmptyStopCell): string {
  switch (cell.kind) {
    case 'apply-stalled': return stallPrompt(cell);
    case 'state-corrupt': return corruptPrompt(cell);
    case 'state-missing': return missingPrompt(cell);
  }
}

function cellTitle(cell: EmptyStopCell): string {
  switch (cell.kind) {
    case 'apply-stalled': return `Empty-stop apply has not committed since ${isoOrUnknown(cell.lastRunMs)}`;
    case 'state-corrupt': return `Empty-stop action record fails the writer's contract — the stage skips every tick`;
    case 'state-missing': return `Empty-stop apply attempts never reach commit — no action record exists`;
  }
}

function emptyStopItem(cell: EmptyStopCell, repo: string): CloudBacklogItem {
  return {
    id: `emptystop-${cell.kind}`,
    title: cellTitle(cell).slice(0, MAX_TITLE_CHARS),
    prompt: cellPrompt(cell),
    area: 'empty-stop',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for the empty-stop apply stage's commit health. Total:
 * any read or fold failure yields no items rather than throwing into
 * discovery.
 */
export async function emptyStopBacklogItems(opts: EmptyStopItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const home = opts.homeDir ?? homedir();
    // Same precedence the sibling fleet-evidence feeds apply: explicit
    // dir, then a non-empty ASHLR_RUNS_DIR, then ~/.ashlr-runs.
    const envRuns = process.env['ASHLR_RUNS_DIR']?.trim();
    const runsDir = opts.runsDir ?? (envRuns !== undefined && envRuns !== '' ? envRuns : join(home, '.ashlr-runs'));
    const nowMs = (opts.now ?? new Date()).getTime();

    // The kill switch parks the stage deliberately: every cell below
    // describes a stage that should be committing, so a confirmed park
    // suppresses them all. An unreadable config leaves the evidence
    // standing — the prompts name the check.
    const off = await (opts.readOff ?? readEmptyStopOff)(runsDir);
    if (off === true) return [];

    const [stateRead, journal] = await Promise.all([
      readSource(join(runsDir, 'queue', 'empty-family-actions.json'), EMPTY_STOP_STATE_MAX_BYTES, false),
      readLedgerTail(join(runsDir, SELF_TICK_HISTORY), EMPTY_STOP_TICK_TAIL_BYTES),
    ]);
    // Without the self-tick journal the stage's health is unverifiable:
    // apply-mode records are the only proof it should be committing.
    if (journal.state !== 'read') return [];
    const { records } = parseSelfTickJournal(journal.text);
    const applyTicks = records
      .filter((r) => r.mode === 'apply' && r.atMs >= nowMs - EMPTY_STOP_LOOKBACK_MS && r.atMs <= nowMs + EMPTY_STOP_FUTURE_SKEW_MS)
      .map((r) => ({ atMs: r.atMs, mode: r.mode }));

    let state: EmptyStopState | 'missing' | 'corrupt';
    if (stateRead.state === 'missing') state = 'missing';
    else if (stateRead.state !== 'healthy') return [];
    else {
      const parsed = parseEmptyStopState(stateRead.text);
      state = parsed === null ? 'corrupt' : parsed;
    }

    const cells = foldEmptyStopCells({ state, applyTicks, nowMs, journalTruncated: journal.truncated === true });
    const limit = Math.max(1, Math.min(opts.limit ?? EMPTY_STOP_BACKLOG_MAX_ITEMS, EMPTY_STOP_ITEM_HARD_MAX));
    return cells.slice(0, limit).map((cell) => emptyStopItem(cell, repo));
  } catch {
    return [];
  }
}
